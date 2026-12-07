require('dotenv').config();
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const admin = require('firebase-admin');
const { initFirebase, getRtdb, getMessaging, isFirebaseReady } = require('./firebase');
const { initDb, getPool, isDbReady } = require('./db');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DEVICE_API_KEY = process.env.DEVICE_API_KEY || 'rahasia-emoist-01';
const DEFAULT_GARDEN_ID = process.env.DEFAULT_GARDEN_ID || 'kebun-blok-1';
const TOKEN_SECRET = process.env.TOKEN_SECRET || `emoist-secret-${DEVICE_API_KEY}`;

// Throttle simpan ke PostgreSQL agar hemat & cepat
const lastSavedHistory = new Map();
const lastAlertSent = new Map();
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

// ==========================================================
// HELPER AUTH & STATUS AGRONOMI
// ==========================================================
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(derived, 'hex'));
}

function createAuthToken(user) {
  const payload = Buffer.from(
    JSON.stringify({ id: user.id, email: user.email, gardenId: user.garden_id, iat: Date.now() })
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyAuthToken(req) {
  const header = req.header('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url');
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function hitungStatus(moisture, min = 30, max = 80) {
  if (moisture == null) return 'BELUM_ADA_DATA';
  if (moisture < min) return 'KERING';
  if (moisture < 45) return 'KURANG';
  if (moisture <= max) return 'IDEAL';
  return 'BECEK';
}

function sedangJamTenangWib(startHour = 22, endHour = 6) {
  const nowUtc = new Date();
  const wibHour = (nowUtc.getUTCHours() + 7) % 24;
  if (startHour > endHour) {
    return wibHour >= startHour || wibHour < endHour;
  }
  return wibHour >= startHour && wibHour < endHour;
}

async function cekDanKirimNotifikasi(gardenId, moisture, temperature) {
  if (!isDbReady() || !isFirebaseReady()) return;

  try {
    const pool = getPool();
    const { rows: settingsRows } = await pool.query(
      'SELECT * FROM notification_settings WHERE garden_id = $1',
      [gardenId]
    );
    const cfg = settingsRows[0];
    if (!cfg || !cfg.push_enabled) return;

    if (cfg.quiet_hours_enabled && sedangJamTenangWib(cfg.quiet_start, cfg.quiet_end)) {
      return;
    }

    let alertTitle = null;
    let alertBody = null;

    if (cfg.moisture_enabled && moisture != null) {
      if (moisture < Number(cfg.moisture_min)) {
        alertTitle = 'Tanah Terlalu Kering!';
        alertBody = `Kelembapan tanah turun ke ${moisture}% (di bawah ${cfg.moisture_min}%). Segera siram tanaman.`;
      } else if (moisture > Number(cfg.moisture_max)) {
        alertTitle = 'Tanah Terlalu Basah (Becek)!';
        alertBody = `Kelembapan tanah mencapai ${moisture}% (di atas ${cfg.moisture_max}%). Hentikan penyiraman & cek drainase.`;
      }
    }

    if (!alertTitle && cfg.temp_enabled && temperature != null) {
      if (temperature < Number(cfg.temp_min) || temperature > Number(cfg.temp_max)) {
        alertTitle = 'Suhu Tanah di Luar Batas!';
        alertBody = `Suhu tanah saat ini ${temperature}°C (rentang ideal ${cfg.temp_min}–${cfg.temp_max}°C).`;
      }
    }

    if (!alertTitle) return;

    const now = Date.now();
    const lastSent = lastAlertSent.get(gardenId) || 0;
    if (now - lastSent < ALERT_COOLDOWN_MS) return;

    const { rows: tokenRows } = await pool.query(
      'SELECT token FROM fcm_tokens WHERE garden_id = $1',
      [gardenId]
    );
    const tokens = tokenRows.map((r) => r.token);
    if (!tokens.length) return;

    const messaging = getMessaging();
    await messaging.sendEachForMulticast({
      tokens,
      notification: { title: alertTitle, body: alertBody },
      data: { gardenId, moisture: String(moisture ?? ''), temperature: String(temperature ?? '') },
    });

    lastAlertSent.set(gardenId, now);
    console.log(`[FCM] Notifikasi terkirim ke ${tokens.length} perangkat (${alertTitle})`);
  } catch (err) {
    console.error('[FCM] Gagal kirim notifikasi:', err.message);
  }
}

function buatRekomendasiAgronomi({ avgMoisture, avgTemp, latestMoisture, latestTemp, plants, notes }) {
  const m = latestMoisture ?? avgMoisture;
  const t = latestTemp ?? avgTemp;
  const namaTanaman = plants.length ? plants.map((p) => p.name).join(', ') : 'tanaman di Kebun Blok 1';
  const media = plants[0]?.growing_medium || 'media tanam';

  if (m == null && t == null) {
    return {
      conditionLabel: 'Menunggu data',
      riskLevel: 'Belum dianalisis',
      summary: 'Menunggu data sensor. Hubungkan perangkat e_Moist atau masukkan catatan manual untuk mendapatkan rekomendasi AI.',
      recommendations: [
        'Tancapkan probe e_Moist pada media tanam dan tekan tombol BOOT selama 1 menit.',
        'Tambahkan informasi jenis tanaman di tab Tanaman agar saran perawatan lebih akurat.',
      ],
      provider: 'agronomy-engine',
    };
  }

  let conditionLabel = 'Optimal';
  let riskLevel = 'Rendah';
  const recommendations = [];

  if (m != null) {
    if (m < 30) {
      conditionLabel = 'Kritis (Kering)';
      riskLevel = 'Tinggi — Stres Kekeringan';
      recommendations.push(`Kelembapan tanah ${m}% berada di bawah batas 30%. Segera lakukan penyiraman bertahap pada ${namaTanaman}.`);
      recommendations.push(`Periksa ${media} dan pertimbangkan mulsa tipis agar penguapan air tidak terlalu cepat.`);
    } else if (m < 45) {
      conditionLabel = 'Perlu Perhatian';
      riskLevel = 'Sedang — Mulai Mengering';
      recommendations.push(`Kelembapan tanah ${m}% mulai menurun (30–44%). Jadwalkan penyiraman ringan sore atau pagi hari.`);
      recommendations.push('Pantau tren 24 jam ke depan menggunakan pengukuran 1 menit e_Moist.');
    } else if (m <= 80) {
      conditionLabel = 'Sehat & Ideal';
      riskLevel = 'Rendah — Aman';
      recommendations.push(`Kelembapan tanah ${m}% berada pada zona ideal (45–80%) untuk ${namaTanaman}. Tidak perlu disiram sekarang.`);
      recommendations.push('Pertahankan pola penyiraman saat ini dan lakukan pengecekan ulang esok hari.');
    } else {
      conditionLabel = 'Terlalu Basah (Becek)';
      riskLevel = 'Tinggi — Risiko Busuk Akar';
      recommendations.push(`Kelembapan tanah ${m}% melebihi 80%. Hentikan penyiraman sementara hingga kadar air turun di bawah 75%.`);
      recommendations.push(`Pastikan lubang drainase pada ${media} tidak tersumbat agar akar tetap mendapat oksigen.`);
    }
  }

  if (t != null) {
    if (t > 35) {
      riskLevel = 'Tinggi — Suhu Panas';
      recommendations.push(`Suhu tanah ${t}°C terlalu tinggi (>35°C). Berikan naungan paranet atau siram di pagi/sore hari.`);
    } else if (t < 18) {
      recommendations.push(`Suhu tanah ${t}°C cukup rendah (<18°C). Pastikan tanaman mendapat cukup sinar matahari pagi.`);
    } else {
      recommendations.push(`Suhu tanah ${t}°C berada dalam rentang nyaman (18–35°C).`);
    }
  }

  if (notes.length > 0) {
    recommendations.push(`Catatan terbaru pengamat ("${notes[0].content.slice(0, 60)}") ikut dipertimbangkan dalam pemantauan berkala.`);
  }

  const summary = `Kondisi ${namaTanaman} saat ini berstatus ${conditionLabel} dengan kelembapan ${m != null ? `${m}%` : 'belum tercatat'}${t != null ? ` dan suhu ${t}°C` : ''}.`;

  return {
    conditionLabel,
    riskLevel,
    summary,
    recommendations,
    provider: 'agronomy-engine',
  };
}

// ==========================================================
// 1. HEALTH CHECK
// ==========================================================
app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    service: 'e-moist-backend',
    firebaseReady: isFirebaseReady(),
    postgresReady: isDbReady(),
    timestamp: new Date().toISOString(),
  });
});

// ==========================================================
// 2. AUTH & PROFIL PENGGUNA (Layar Login, Buat Akun, Edit Profil)
// ==========================================================
app.post('/api/auth/register', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { name, email, password } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanPass = String(password || '');

  if (!cleanName || !cleanEmail || cleanPass.length < 8) {
    return res.status(400).json({ error: 'Nama, email, dan kata sandi minimal 8 karakter wajib diisi.' });
  }

  try {
    const pool = getPool();
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [cleanEmail]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Email sudah terdaftar. Silakan masuk dengan akun tersebut.' });
    }

    let firebaseUid = null;
    if (isFirebaseReady()) {
      try {
        const fbUser = await admin.auth().createUser({
          email: cleanEmail,
          password: cleanPass,
          displayName: cleanName,
        });
        firebaseUid = fbUser.uid;
      } catch (fbErr) {
        if (fbErr.code === 'auth/email-already-exists') {
          const existingFb = await admin.auth().getUserByEmail(cleanEmail);
          firebaseUid = existingFb.uid;
        }
      }
    }

    const passwordHash = hashPassword(cleanPass);
    const { rows } = await pool.query(
      `INSERT INTO users (firebase_uid, name, email, password_hash, garden_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, firebase_uid, name, email, garden_id, created_at`,
      [firebaseUid, cleanName, cleanEmail, passwordHash, DEFAULT_GARDEN_ID]
    );

    const user = rows[0];
    const token = createAuthToken(user);
    return res.status(201).json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        gardenId: user.garden_id,
      },
    });
  } catch (err) {
    console.error('[Auth Register] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mendaftarkan akun' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { email, username, password } = req.body || {};
  const identifier = String(email || username || '').trim().toLowerCase();
  const cleanPass = String(password || '');

  if (!identifier || !cleanPass) {
    return res.status(400).json({ error: 'Email/Username dan kata sandi wajib diisi.' });
  }

  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, firebase_uid, name, email, password_hash, garden_id
       FROM users
       WHERE LOWER(email) = $1 OR LOWER(name) = $1
       LIMIT 1`,
      [identifier]
    );

    const user = rows[0];
    if (!user || !verifyPassword(cleanPass, user.password_hash)) {
      return res.status(401).json({ error: 'Email/username atau kata sandi salah.' });
    }

    const token = createAuthToken(user);
    return res.json({
      token,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        gardenId: user.garden_id,
      },
    });
  } catch (err) {
    console.error('[Auth Login] Error:', err.message);
    return res.status(500).json({ error: 'Gagal masuk ke akun' });
  }
});

app.put('/api/auth/profile', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const auth = verifyAuthToken(req);
  if (!auth) return res.status(401).json({ error: 'Sesi tidak valid. Silakan login ulang.' });

  const { name, email } = req.body || {};
  const cleanName = String(name || '').trim();
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanName || !cleanEmail) {
    return res.status(400).json({ error: 'Nama dan email tidak boleh kosong.' });
  }

  try {
    const { rows } = await getPool().query(
      `UPDATE users SET name = $1, email = $2 WHERE id = $3
       RETURNING id, name, email, garden_id`,
      [cleanName, cleanEmail, auth.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Pengguna tidak ditemukan.' });
    return res.json({
      user: {
        id: rows[0].id,
        name: rows[0].name,
        email: rows[0].email,
        gardenId: rows[0].garden_id,
      },
    });
  } catch (err) {
    console.error('[Auth Profile] Error:', err.message);
    return res.status(500).json({ error: 'Gagal memperbarui profil' });
  }
});

app.put('/api/auth/password', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const auth = verifyAuthToken(req);
  if (!auth) return res.status(401).json({ error: 'Sesi tidak valid. Silakan login ulang.' });

  const { currentPassword, newPassword } = req.body || {};
  if (!currentPassword || String(newPassword || '').length < 8) {
    return res.status(400).json({ error: 'Kata sandi baru minimal 8 karakter.' });
  }

  try {
    const pool = getPool();
    const { rows } = await pool.query('SELECT id, password_hash FROM users WHERE id = $1', [auth.id]);
    if (!rows[0] || !verifyPassword(currentPassword, rows[0].password_hash)) {
      return res.status(401).json({ error: 'Kata sandi saat ini tidak sesuai.' });
    }
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(newPassword), auth.id]);
    return res.json({ ok: true });
  } catch (err) {
    console.error('[Auth Password] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mengubah kata sandi' });
  }
});

// ==========================================================
// 3. LIVE REAL-TIME DATA (FIREBASE RTDB -> MOBILE APP)
// ==========================================================
app.get('/api/gardens/:gardenId/live', async (req, res) => {
  const { gardenId } = req.params;
  try {
    let live = null;

    if (isFirebaseReady()) {
      const snap = await getRtdb().ref(`gardens/${gardenId}/live`).once('value');
      live = snap.val();
    }

    // Fallback ke pembacaan terakhir PostgreSQL jika RTDB masih kosong
    if (!live && isDbReady()) {
      const { rows } = await getPool().query(
        `SELECT device_id, moisture, temperature, adc, voltage, digital_status, status, source, recorded_at
         FROM sensor_readings
         WHERE garden_id = $1
         ORDER BY recorded_at DESC
         LIMIT 1`,
        [gardenId]
      );
      if (rows[0]) {
        const r = rows[0];
        live = {
          deviceId: r.device_id || 'emoist-01',
          gardenId,
          moisture: r.moisture != null ? Number(r.moisture) : null,
          temperature: r.temperature != null ? Number(r.temperature) : null,
          adc: r.adc,
          voltage: r.voltage != null ? Number(r.voltage) : null,
          digitalStatus: r.digital_status,
          status: r.status,
          lastSeen: new Date(r.recorded_at).getTime(),
          updatedAt: r.recorded_at,
        };
      }
    }

    const now = Date.now();
    const isOnline = Boolean(live?.lastSeen && now - Number(live.lastSeen) <= 45000);

    return res.json({
      gardenId,
      connected: Boolean(live),
      isOnline,
      live: live || null,
      serverTime: now,
    });
  } catch (err) {
    console.error('[Live] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mengambil data live' });
  }
});

// ==========================================================
// 4. ENDPOINT IOT ESP32 -> RAILWAY -> FIREBASE RTDB + POSTGRES
// ==========================================================
app.post('/api/iot/readings', async (req, res) => {
  const apiKey = req.header('X-API-Key');
  if (apiKey !== DEVICE_API_KEY) {
    return res.status(401).json({ error: 'API Key tidak valid' });
  }

  const {
    deviceId = 'emoist-01',
    moisture,
    temperature = null,
    adc = null,
    voltage = null,
    digitalStatus = null,
    status,
    minMoisture = null,
    maxMoisture = null,
    isFinal = false,
  } = req.body || {};

  if (moisture == null || Number.isNaN(Number(moisture))) {
    return res.status(400).json({ error: 'Field moisture wajib berupa angka' });
  }

  const moistureNum = Number(moisture);
  const tempNum = temperature != null && !Number.isNaN(Number(temperature)) ? Number(temperature) : null;
  const finalStatus = status || hitungStatus(moistureNum);
  const nowMs = Date.now();
  let gardenId = DEFAULT_GARDEN_ID;

  try {
    if (isDbReady()) {
      const pool = getPool();
      const { rows } = await pool.query('SELECT id FROM gardens WHERE device_id = $1 LIMIT 1', [deviceId]);
      if (rows[0]) gardenId = rows[0].id;
    }

    // 1) Update LIVE ke Firebase Realtime Database (gunakan .update agar suhu manual tidak tertimpa null)
    if (isFirebaseReady()) {
      const rtdb = getRtdb();
      const livePatch = {
        deviceId,
        gardenId,
        moisture: moistureNum,
        adc: adc != null ? Number(adc) : null,
        voltage: voltage != null ? Number(voltage) : null,
        digitalStatus: digitalStatus != null ? Number(digitalStatus) : null,
        status: finalStatus,
        minMoisture: minMoisture != null ? Number(minMoisture) : null,
        maxMoisture: maxMoisture != null ? Number(maxMoisture) : null,
        isFinal: Boolean(isFinal),
        lastSeen: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (tempNum != null) livePatch.temperature = tempNum;

      await Promise.all([
        rtdb.ref(`devices/${deviceId}/live`).update(livePatch),
        rtdb.ref(`gardens/${gardenId}/live`).update(livePatch),
      ]);
    }

    // 2) Simpan histori ke PostgreSQL (selalu simpan jika isFinal=true, atau tiap 30 detik / perubahan >= 2%)
    let savedToHistory = false;
    if (isDbReady()) {
      const prev = lastSavedHistory.get(deviceId);
      const shouldSave =
        Boolean(isFinal) ||
        !prev ||
        nowMs - prev.time >= 30000 ||
        Math.abs(moistureNum - prev.moisture) >= 2 ||
        finalStatus !== prev.status;

      if (shouldSave) {
        const pool = getPool();
        await pool.query(
          `INSERT INTO sensor_readings
            (garden_id, device_id, moisture, temperature, adc, voltage, digital_status, status, source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'sensor')`,
          [gardenId, deviceId, moistureNum, tempNum, adc, voltage, digitalStatus, finalStatus]
        );
        lastSavedHistory.set(deviceId, { time: nowMs, moisture: moistureNum, status: finalStatus });
        savedToHistory = true;
      }
    }

    cekDanKirimNotifikasi(gardenId, moistureNum, tempNum);

    return res.status(201).json({
      ok: true,
      gardenId,
      firebaseUpdated: isFirebaseReady(),
      savedToHistory,
      timestamp: nowMs,
    });
  } catch (err) {
    console.error('[IoT] Error memproses reading:', err.message);
    return res.status(500).json({ error: 'Gagal memproses data sensor' });
  }
});

// ==========================================================
// 5. INPUT MANUAL (Layar Input Kelembapan & Input Suhu di Figma)
// ==========================================================
app.post('/api/manual/readings', async (req, res) => {
  const { gardenId = DEFAULT_GARDEN_ID, moisture = null, temperature = null } = req.body || {};
  if (moisture == null && temperature == null) {
    return res.status(400).json({ error: 'Isi minimal moisture atau temperature' });
  }

  try {
    const nowMs = Date.now();
    const moistureNum = moisture != null ? Number(moisture) : null;
    const tempNum = temperature != null ? Number(temperature) : null;
    const status = hitungStatus(moistureNum);

    if (isDbReady()) {
      const pool = getPool();
      await pool.query(
        `INSERT INTO sensor_readings (garden_id, moisture, temperature, status, source)
         VALUES ($1, $2, $3, $4, 'manual')`,
        [gardenId, moistureNum, tempNum, status]
      );
    }

    if (isFirebaseReady()) {
      const rtdb = getRtdb();
      const patch = { lastManualInputAt: nowMs, updatedAt: new Date(nowMs).toISOString() };
      if (moistureNum != null) {
        patch.moisture = moistureNum;
        patch.status = status;
      }
      if (tempNum != null) patch.temperature = tempNum;
      await rtdb.ref(`gardens/${gardenId}/live`).update(patch);
    }

    return res.status(201).json({ ok: true, gardenId, moisture: moistureNum, temperature: tempNum });
  } catch (err) {
    console.error('[Manual] Error:', err.message);
    return res.status(500).json({ error: 'Gagal menyimpan input manual' });
  }
});

// ==========================================================
// 6. RINGKASAN, GRAFIK, RIWAYAT & EKSPOR CSV
// ==========================================================
app.get('/api/gardens/:gardenId/summary', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });

  const { gardenId } = req.params;
  const days = req.query.range === '30d' ? 30 : req.query.range === '1d' ? 1 : 7;

  try {
    const pool = getPool();
    const { rows: avgRows } = await pool.query(
      `SELECT
         ROUND(AVG(moisture)::numeric, 1) AS avg_moisture,
         ROUND(MIN(moisture)::numeric, 1) AS min_moisture,
         ROUND(MAX(moisture)::numeric, 1) AS max_moisture,
         ROUND(AVG(temperature)::numeric, 1) AS avg_temperature,
         COUNT(*)::int AS total_readings
       FROM sensor_readings
       WHERE garden_id = $1 AND recorded_at >= NOW() - ($2 || ' days')::interval`,
      [gardenId, days]
    );

    const { rows: dailyRows } = await pool.query(
      `SELECT
         TO_CHAR(recorded_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD') AS date,
         ROUND(AVG(moisture)::numeric, 1) AS moisture,
         ROUND(AVG(temperature)::numeric, 1) AS temperature,
         COUNT(*)::int AS samples
       FROM sensor_readings
       WHERE garden_id = $1 AND recorded_at >= NOW() - ($2 || ' days')::interval
       GROUP BY 1
       ORDER BY 1 ASC`,
      [gardenId, days]
    );

    return res.json({
      gardenId,
      days,
      summary: avgRows[0],
      dailyTrend: dailyRows,
    });
  } catch (err) {
    console.error('[Summary] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mengambil ringkasan' });
  }
});

app.get('/api/gardens/:gardenId/readings', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { gardenId } = req.params;
  const limit = Math.min(Number(req.query.limit) || 60, 200);
  try {
    const { rows } = await getPool().query(
      `SELECT id, device_id, moisture, temperature, adc, voltage, status, source, recorded_at
       FROM sensor_readings
       WHERE garden_id = $1
       ORDER BY recorded_at DESC
       LIMIT $2`,
      [gardenId, limit]
    );
    return res.json({ gardenId, readings: rows });
  } catch (err) {
    console.error('[Readings] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mengambil riwayat pembacaan' });
  }
});

app.get('/api/gardens/:gardenId/export', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { gardenId } = req.params;
  const days = req.query.range === '30d' ? 30 : req.query.range === '1d' ? 1 : 7;
  try {
    const { rows } = await getPool().query(
      `SELECT recorded_at, moisture, temperature, adc, voltage, status, source
       FROM sensor_readings
       WHERE garden_id = $1 AND recorded_at >= NOW() - ($2 || ' days')::interval
       ORDER BY recorded_at DESC`,
      [gardenId, days]
    );
    const header = 'waktu,kelembapan_persen,suhu_c,adc,voltase,status,sumber';
    const lines = rows.map(
      (r) =>
        `${new Date(r.recorded_at).toISOString()},${r.moisture ?? ''},${r.temperature ?? ''},${r.adc ?? ''},${r.voltage ?? ''},${r.status ?? ''},${r.source}`
    );
    const csv = [header, ...lines].join('\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="laporan-${gardenId}-${days}hari.csv"`);
    return res.send(csv);
  } catch (err) {
    console.error('[Export] Error:', err.message);
    return res.status(500).json({ error: 'Gagal mengekspor laporan' });
  }
});

// ==========================================================
// 7. REKOMENDASI AI (Layar Rekomendasi AI & Ringkasan Kebun)
// ==========================================================
app.get('/api/gardens/:gardenId/ai-recommendation', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { gardenId } = req.params;

  try {
    const pool = getPool();
    const [{ rows: avgRows }, { rows: plantRows }, { rows: noteRows }] = await Promise.all([
      pool.query(
        `SELECT ROUND(AVG(moisture)::numeric, 1) AS avg_moisture, ROUND(AVG(temperature)::numeric, 1) AS avg_temperature
         FROM sensor_readings WHERE garden_id = $1 AND recorded_at >= NOW() - INTERVAL '7 days'`,
        [gardenId]
      ),
      pool.query('SELECT name, variety, growing_medium FROM plants WHERE garden_id = $1 ORDER BY created_at DESC', [gardenId]),
      pool.query('SELECT content, created_at FROM observer_notes WHERE garden_id = $1 ORDER BY created_at DESC LIMIT 3', [gardenId]),
    ]);

    let latestMoisture = null;
    let latestTemp = null;
    if (isFirebaseReady()) {
      const snap = await getRtdb().ref(`gardens/${gardenId}/live`).once('value');
      const live = snap.val();
      if (live) {
        latestMoisture = live.moisture != null ? Number(live.moisture) : null;
        latestTemp = live.temperature != null ? Number(live.temperature) : null;
      }
    }

    const avgMoisture = avgRows[0]?.avg_moisture != null ? Number(avgRows[0].avg_moisture) : null;
    const avgTemp = avgRows[0]?.avg_temperature != null ? Number(avgRows[0].avg_temperature) : null;

    let result = buatRekomendasiAgronomi({
      avgMoisture,
      avgTemp,
      latestMoisture,
      latestTemp,
      plants: plantRows,
      notes: noteRows,
    });

    // Opsional: gunakan Gemini API jika GEMINI_API_KEY diset di Railway Variables
    if (process.env.GEMINI_API_KEY && (latestMoisture != null || avgMoisture != null)) {
      try {
        const prompt = `Anda adalah asisten agronomi aplikasi e_Moist berbahasa Indonesia singkat dan praktis.
Data kebun:
- Tanaman: ${plantRows.map((p) => `${p.name} (${p.variety || '-'}, media: ${p.growing_medium || '-'})`).join('; ') || 'Belum dicatat'}
- Kelembapan terbaru: ${latestMoisture ?? '-'}%, rata-rata 7 hari: ${avgMoisture ?? '-'}%
- Suhu terbaru: ${latestTemp ?? '-'}°C, rata-rata 7 hari: ${avgTemp ?? '-'}%
- Catatan pengamat: ${noteRows.map((n) => n.content).join(' | ') || 'Tidak ada'}
Balas JSON murni: {"conditionLabel":"...","riskLevel":"...","summary":"...","recommendations":["...","...","..."]}`;

        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json' },
            }),
          }
        );
        if (resp.ok) {
          const data = await resp.json();
          const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) {
            const parsed = JSON.parse(text);
            if (parsed.summary && Array.isArray(parsed.recommendations)) {
              result = { ...parsed, provider: 'gemini-2.5-flash' };
            }
          }
        }
      } catch (aiErr) {
        console.warn('[AI] Fallback ke agronomy-engine:', aiErr.message);
      }
    }

    return res.json({
      gardenId,
      generatedAt: new Date().toISOString(),
      metrics: { latestMoisture, latestTemp, avgMoisture, avgTemp },
      ...result,
    });
  } catch (err) {
    console.error('[AI] Error:', err.message);
    return res.status(500).json({ error: 'Gagal membuat rekomendasi AI' });
  }
});

// ==========================================================
// 8. TANAMAN, CATATAN PENGAMAT & PENGATURAN NOTIFIKASI
// ==========================================================
app.get('/api/gardens/:gardenId/plants', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { rows } = await getPool().query(
    'SELECT * FROM plants WHERE garden_id = $1 ORDER BY created_at DESC',
    [req.params.gardenId]
  );
  res.json({ plants: rows });
});

app.post('/api/gardens/:gardenId/plants', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { name, variety = null, location = 'Kebun Blok 1', growingMedium = null } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Nama tanaman wajib diisi' });
  const { rows } = await getPool().query(
    `INSERT INTO plants (garden_id, name, variety, location, growing_medium)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [req.params.gardenId, name, variety, location, growingMedium]
  );
  res.status(201).json({ plant: rows[0] });
});

app.delete('/api/gardens/:gardenId/plants/:plantId', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  await getPool().query('DELETE FROM plants WHERE id = $1 AND garden_id = $2', [
    req.params.plantId,
    req.params.gardenId,
  ]);
  res.json({ ok: true });
});

app.get('/api/gardens/:gardenId/notes', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { rows } = await getPool().query(
    'SELECT * FROM observer_notes WHERE garden_id = $1 ORDER BY created_at DESC LIMIT 50',
    [req.params.gardenId]
  );
  res.json({ notes: rows });
});

app.post('/api/gardens/:gardenId/notes', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { content, moistureSnapshot = null, temperatureSnapshot = null } = req.body || {};
  if (!content) return res.status(400).json({ error: 'Isi catatan tidak boleh kosong' });
  const { rows } = await getPool().query(
    `INSERT INTO observer_notes (garden_id, content, moisture_snapshot, temperature_snapshot)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [req.params.gardenId, content, moistureSnapshot, temperatureSnapshot]
  );
  res.status(201).json({ note: rows[0] });
});

app.get('/api/gardens/:gardenId/notification-settings', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { rows } = await getPool().query(
    'SELECT * FROM notification_settings WHERE garden_id = $1',
    [req.params.gardenId]
  );
  res.json({ settings: rows[0] || null });
});

app.put('/api/gardens/:gardenId/notification-settings', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const {
    moistureEnabled = true,
    moistureMin = 30,
    moistureMax = 80,
    tempEnabled = true,
    tempMin = 18,
    tempMax = 35,
    pushEnabled = true,
    soundVibration = true,
    quietHoursEnabled = true,
    quietStart = 22,
    quietEnd = 6,
  } = req.body || {};

  const { rows } = await getPool().query(
    `UPDATE notification_settings SET
       moisture_enabled = $2, moisture_min = $3, moisture_max = $4,
       temp_enabled = $5, temp_min = $6, temp_max = $7,
       push_enabled = $8, sound_vibration = $9,
       quiet_hours_enabled = $10, quiet_start = $11, quiet_end = $12,
       updated_at = NOW()
     WHERE garden_id = $1 RETURNING *`,
    [
      req.params.gardenId,
      moistureEnabled, moistureMin, moistureMax,
      tempEnabled, tempMin, tempMax,
      pushEnabled, soundVibration,
      quietHoursEnabled, quietStart, quietEnd,
    ]
  );
  res.json({ settings: rows[0] });
});

app.post('/api/devices/fcm-token', async (req, res) => {
  if (!isDbReady()) return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  const { token, gardenId = DEFAULT_GARDEN_ID } = req.body || {};
  if (!token) return res.status(400).json({ error: 'FCM token wajib diisi' });
  await getPool().query(
    `INSERT INTO fcm_tokens (token, garden_id, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (token) DO UPDATE SET garden_id = EXCLUDED.garden_id, updated_at = NOW()`,
    [token, gardenId]
  );
  res.json({ ok: true });
});

async function start() {
  initFirebase();
  await initDb();
  app.listen(PORT, () => {
    console.log(`[e-Moist Backend] Berjalan di port ${PORT}`);
  });
}

start();

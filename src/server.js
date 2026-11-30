require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { initFirebase, getRtdb, getMessaging, isFirebaseReady } = require('./firebase');
const { initDb, getPool, isDbReady } = require('./db');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DEVICE_API_KEY = process.env.DEVICE_API_KEY || 'rahasia-emoist-01';
const DEFAULT_GARDEN_ID = process.env.DEFAULT_GARDEN_ID || 'kebun-blok-1';

// Throttle simpan ke PostgreSQL agar hemat & cepat (tiap 30 detik atau jika berubah >= 2%)
const lastSavedHistory = new Map();
// Cooldown notifikasi push 30 menit agar HP tidak spam
const lastAlertSent = new Map();
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;

function hitungStatus(moisture, min = 30, max = 80) {
  if (moisture == null) return 'BELUM_ADA_DATA';
  if (moisture < min) return 'KERING';
  if (moisture > max) return 'BASAH';
  return 'SEDANG';
}

function sedangJamTenangWib(startHour = 22, endHour = 6) {
  // Waktu Indonesia Barat (UTC+7)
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
        alertTitle = 'Tanah Terlalu Basah!';
        alertBody = `Kelembapan tanah mencapai ${moisture}% (di atas ${cfg.moisture_max}%).`;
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
// 2. ENDPOINT IOT ESP32 -> RAILWAY -> FIREBASE RTDB + POSTGRES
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
    // Cari garden berdasarkan deviceId jika PostgreSQL aktif
    if (isDbReady()) {
      const pool = getPool();
      const { rows } = await pool.query('SELECT id FROM gardens WHERE device_id = $1 LIMIT 1', [deviceId]);
      if (rows[0]) gardenId = rows[0].id;
    }

    // 1) Update LIVE ke Firebase Realtime Database (real-time ke Mobile App)
    if (isFirebaseReady()) {
      const rtdb = getRtdb();
      const livePayload = {
        deviceId,
        gardenId,
        moisture: moistureNum,
        temperature: tempNum,
        adc: adc != null ? Number(adc) : null,
        voltage: voltage != null ? Number(voltage) : null,
        digitalStatus: digitalStatus != null ? Number(digitalStatus) : null,
        status: finalStatus,
        minMoisture: minMoisture != null ? Number(minMoisture) : null,
        maxMoisture: maxMoisture != null ? Number(maxMoisture) : null,
        lastSeen: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };

      await Promise.all([
        rtdb.ref(`devices/${deviceId}/live`).set(livePayload),
        rtdb.ref(`gardens/${gardenId}/live`).set(livePayload),
      ]);
    }

    // 2) Simpan histori ke PostgreSQL (tiap 30 detik atau jika ada perubahan >= 2% / status berubah)
    let savedToHistory = false;
    if (isDbReady()) {
      const prev = lastSavedHistory.get(deviceId);
      const shouldSave =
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

    // 3) Cek notifikasi ambang batas di background (tanpa memperlambat respons ke ESP32)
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
// 3. INPUT MANUAL (Layar Input Kelembapan & Input Suhu di Figma)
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
// 4. RINGKASAN & GRAFIK (Layar Laporan, Analisis, Ringkasan)
// ==========================================================
app.get('/api/gardens/:gardenId/summary', async (req, res) => {
  if (!isDbReady()) {
    return res.status(503).json({ error: 'PostgreSQL belum aktif' });
  }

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
         ROUND(AVG(temperature)::numeric, 1) AS temperature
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

// ==========================================================
// 5. TANAMAN & CATATAN PENGAMAT & PENGATURAN NOTIFIKASI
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

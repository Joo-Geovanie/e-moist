const { Pool } = require('pg');

let pool = null;
let dbReady = false;

async function initDb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.warn('[DB] DATABASE_URL belum diset — mode Firebase live saja (tanpa histori PostgreSQL).');
    return false;
  }

  try {
    pool = new Pool({
      connectionString,
      ssl: connectionString.includes('localhost') || connectionString.includes('127.0.0.1')
        ? false
        : { rejectUnauthorized: false },
    });

    await pool.query('SELECT 1');

    // Auto-create semua tabel sesuai fitur desain Figma e_Moist
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gardens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        device_id TEXT UNIQUE,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        firebase_uid TEXT,
        name TEXT NOT NULL,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        garden_id TEXT NOT NULL DEFAULT 'kebun-blok-1' REFERENCES gardens(id),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS plants (
        id SERIAL PRIMARY KEY,
        garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        variety TEXT,
        location TEXT,
        growing_medium TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS sensor_readings (
        id BIGSERIAL PRIMARY KEY,
        garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        device_id TEXT,
        moisture NUMERIC(5,2),
        temperature NUMERIC(5,2),
        adc INTEGER,
        voltage NUMERIC(4,2),
        digital_status SMALLINT,
        status TEXT,
        source TEXT NOT NULL DEFAULT 'sensor',
        recorded_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS idx_readings_garden_time
        ON sensor_readings (garden_id, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS observer_notes (
        id SERIAL PRIMARY KEY,
        garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        moisture_snapshot NUMERIC(5,2),
        temperature_snapshot NUMERIC(5,2),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS notification_settings (
        garden_id TEXT PRIMARY KEY REFERENCES gardens(id) ON DELETE CASCADE,
        moisture_enabled BOOLEAN DEFAULT TRUE,
        moisture_min NUMERIC(5,2) DEFAULT 30,
        moisture_max NUMERIC(5,2) DEFAULT 80,
        temp_enabled BOOLEAN DEFAULT TRUE,
        temp_min NUMERIC(5,2) DEFAULT 18,
        temp_max NUMERIC(5,2) DEFAULT 35,
        push_enabled BOOLEAN DEFAULT TRUE,
        sound_vibration BOOLEAN DEFAULT TRUE,
        quiet_hours_enabled BOOLEAN DEFAULT TRUE,
        quiet_start SMALLINT DEFAULT 22,
        quiet_end SMALLINT DEFAULT 6,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS fcm_tokens (
        token TEXT PRIMARY KEY,
        garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS ai_recommendations (
        id SERIAL PRIMARY KEY,
        garden_id TEXT NOT NULL REFERENCES gardens(id) ON DELETE CASCADE,
        condition_label TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        summary TEXT NOT NULL,
        recommendations JSONB NOT NULL DEFAULT '[]'::jsonb,
        provider TEXT NOT NULL DEFAULT 'agronomy-engine',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    const defaultGardenId = process.env.DEFAULT_GARDEN_ID || 'kebun-blok-1';
    await pool.query(
      `INSERT INTO gardens (id, name, device_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO NOTHING`,
      [defaultGardenId, 'Kebun Blok 1', 'emoist-01']
    );

    await pool.query(
      `INSERT INTO notification_settings (garden_id)
       VALUES ($1)
       ON CONFLICT (garden_id) DO NOTHING`,
      [defaultGardenId]
    );

    dbReady = true;
    console.log('[DB] PostgreSQL terhubung & tabel siap.');
    return true;
  } catch (err) {
    console.error('[DB] Gagal koneksi PostgreSQL:', err.message);
    return false;
  }
}

function getPool() {
  return pool;
}

function isDbReady() {
  return dbReady;
}

module.exports = {
  initDb,
  getPool,
  isDbReady,
};

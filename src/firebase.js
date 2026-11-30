const admin = require('firebase-admin');

let db = null;
let messaging = null;
let firebaseReady = false;

function parseServiceAccount(raw) {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Mendukung format Base64 jika user memilih encode Base64 di Railway Variables
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return JSON.parse(decoded);
  }
}

function initFirebase() {
  const dbUrl = process.env.FIREBASE_DB_URL;
  const rawCred = process.env.FIREBASE_SERVICE_ACCOUNT;

  if (!dbUrl || !rawCred) {
    console.warn('[Firebase] FIREBASE_DB_URL atau FIREBASE_SERVICE_ACCOUNT belum diset.');
    return { firebaseReady: false };
  }

  try {
    const serviceAccount = parseServiceAccount(rawCred);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount),
        databaseURL: dbUrl,
      });
    }
    db = admin.database();
    messaging = admin.messaging();
    firebaseReady = true;
    console.log('[Firebase] Terhubung ke Realtime Database:', dbUrl);
  } catch (err) {
    console.error('[Firebase] Gagal inisialisasi:', err.message);
  }

  return { firebaseReady };
}

function getRtdb() {
  return db;
}

function getMessaging() {
  return messaging;
}

function isFirebaseReady() {
  return firebaseReady;
}

module.exports = {
  initFirebase,
  getRtdb,
  getMessaging,
  isFirebaseReady,
};

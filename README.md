# e-Moist Backend (Railway Pro + Firebase Free Tier)

Backend penghubung antara ESP32 (`e_Moist`), **Firebase Realtime Database + FCM**, dan **PostgreSQL** di Railway Pro.

## Variabel Lingkungan di Railway (`Variables`)

Tambahkan variabel berikut di service backend Railway:

- `DEVICE_API_KEY`: `rahasia-emoist-01` *(samakan dengan kode ESP32)*
- `DEFAULT_GARDEN_ID`: `kebun-blok-1`
- `FIREBASE_DB_URL`: `https://e-moist-d0384-default-rtdb.asia-southeast1.firebasedatabase.app`
- `FIREBASE_SERVICE_ACCOUNT`: *tempel seluruh isi file JSON Service Account Firebase*
- `DATABASE_URL`: *referensi otomatis dari service PostgreSQL di Railway (`${{Postgres.DATABASE_URL}}`)*

## Endpoint Utama

- `GET /health` — cek status server, Firebase, dan PostgreSQL
- `POST /api/iot/readings` — menerima data JSON dari ESP32 (header `X-API-Key`)
- `POST /api/manual/readings` — input manual kelembapan / suhu dari mobile app
- `GET /api/gardens/:gardenId/summary?range=7d` — ringkasan & tren harian
- `GET / POST /api/gardens/:gardenId/plants` — manajemen tanaman
- `GET / POST /api/gardens/:gardenId/notes` — catatan pengamat
- `GET / PUT /api/gardens/:gardenId/notification-settings` — ambang batas & jam tenang
- `POST /api/devices/fcm-token` — daftarkan token push notification HP

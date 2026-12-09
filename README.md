# HookForge Web — MVP Foundation

Satu web, satu produk: **HookForge** (alat hook teks, halaman "Hook") +
**HookClip** (auto-clipper) — satu akun, satu dashboard, satu kuota,
satu landing gabungan. Dibangun mengikuti keputusan terkunci di
`../blueprint.md` (Fase 0 gratis dulu, kuota ±120 menit/bulan, menu harga
tampil sebagai pajangan "Gratis selama masa peluncuran" TANPA checkout,
tanpa social proof karangan).

## Cara menjalankan

```bash
cd ~/workspace/hookforge-autoclipper/web
node --env-file=.env server.js   # dengan .env berisi DATABASE_URL → Neon
node server.js                   # tanpa DATABASE_URL → SQLite lokal
# buka http://localhost:3100
```

Tidak ada langkah build. Mode Neon memakai driver
`@neondatabase/serverless` (sudah di `dependencies`); mode lokal murni
`node:http` + `node:sqlite` bawaan Node 24.

## Variabel lingkungan

| Var | Default | Keterangan |
|---|---|---|
| `PORT` | `3100` | Port HTTP |
| `DATABASE_URL` | _(kosong)_ | String koneksi Postgres. Host `*.neon.tech` → driver serverless HTTPS; Postgres lain → `pg`; kosong → SQLite. Lihat bagian Database. |
| `HF_FREE_MINUTES` | `120` | Jatah gratis per akun per bulan (menit video) |
| `HF_SESSION_DAYS` | `30` | Masa berlaku sesi login |

## Database

- Skema + migrasi otomatis (`CREATE TABLE IF NOT EXISTS`) untuk:
  `users`, `sessions`, `projects`, `jobs`, `clips`, `quota_ledger`,
  `hook_analyses`, `plan_interest`. SQL ditulis portabel (placeholder `?`,
  PK UUID dari aplikasi) supaya jalan di SQLite maupun Postgres.
- **Status saat ini: Neon LIVE** (terverifikasi ujung-ke-ujung 27/11).
  Connection string ada di `.env` lokal (mode 600, JANGAN commit/cetak)
  menunjuk database `neondb` proyek Neon `plain-lab-26627674`
  (Postgres 18.7, endpoint pooled).
- **Keputusan driver (gap #1 — SELESAI):** bila host `DATABASE_URL`
  mengandung `neon.tech`, `src/db.js` memakai
  **`@neondatabase/serverless` mode HTTP** (`sql.query(text, params)`),
  BUKAN `pg`. Alasannya terukur: koneksi `pg` langsung dari VM ini gagal
  di upgrade TLS ke pooler Neon ("error establishing an SSL connection")
  — TCP 5432 tersambung tapi jalur TLS egress sandbox rusak — sedangkan
  driver serverless bicara HTTPS biasa ke database yang sama dan terbukti
  jalan. Adaptasi placeholder (`?` → `$n`) dan bentuk hasil tetap
  terpusat di `src/db.js`; route tidak tahu driver apa yang aktif.
  URL Postgres non-Neon tetap memakai `pg`; tanpa `DATABASE_URL` app
  jatuh ke SQLite lokal (`data/hookforge.db`) dengan log jelas — tidak
  pernah diam-diam mengklaim terhubung ke Neon.
- **Konsekuensi produksi:** host produksi harus memakai driver serverless
  yang sama, ATAU berjalan di jaringan yang TCP 5432 + TLS-nya utuh
  (di sana jalur `pg` bisa dipakai). Skema yang sama terbuat otomatis di
  engine mana pun.
- Bukti verifikasi Neon (27/11): log startup `(db: neon)`; 8 tabel skema
  terdaftar di `information_schema` neondb; alur curl signup → logout →
  login → buat proyek → halaman kuota 120 menit terbaca dari baris
  `users`/`projects`/`quota_ledger` di Neon; job video 12 detik gagal
  cepat dan ledger Neon mencatat `charge −1` lalu `refund +1` (saldo
  kembali 120). User QC dibersihkan sesudah pengujian.
- **Kuota = ledger append-only** (`quota_ledger`): baris tidak pernah
  di-update/dihapus. Periode `YYYY-MM` zona Asia/Jakarta. Sentuhan pertama
  tiap periode menambahkan satu baris `allowance` +120; proses video
  menambahkan `charge` −menit; proses gagal menambahkan `refund` +menit.
  Saldo = jumlah baris periode itu — reset bulan tidak bisa menghapus
  atau menggandakan riwayat secara diam-diam.

## Yang NYATA (terverifikasi ujung-ke-ujung lokal)

- Daftar/login email + sesi (hash kata sandi scrypt, cookie HttpOnly,
  token sesi ter-hash di DB, CSRF token di semua form sesudah login).
- Dwibahasa ID/EN penuh: semua string di `src/strings.js`; bahasa default
  dari `Accept-Language`, sakelar ID/EN di header, pilihan tersimpan di
  akun; `/id` merender landing berbahasa Indonesia. Alasan Skor Hook
  mengikuti bahasa VIDEO (dari mesin), bukan bahasa antarmuka — sesuai
  blueprint.
- Landing gabungan: hero + kolom tempel link, **galeri contoh dari klip
  ASLI pipeline** (`prototype/clips-v6`, skor + alasan asli), cara kerja,
  fitur, harga pajangan (harga coret + label gratis masa peluncuran,
  tombol paket berbayar = formulir daftar minat, BUKAN checkout), metode
  bayar sebagai info, FAQ, CTA penutup. Tidak ada angka/testimoni karangan.
- Buat proyek: upload file (parser multipart streaming ke disk, maks 1 GB,
  durasi di-probe ffprobe; file tak terbaca ditolak) atau tempel link
  YouTube. Estimasi kuota tampil SEBELUM proses (dibulatkan ke atas per
  menit). Proyek link ditagih sesuai durasi aktual sesudah unduhan.
- Job runner latar belakang (antre serial — wajib, karena direktori kerja
  prototipe dipakai bersama) menjalankan **hookclip.py asli**: transkrip →
  penilaian → render. Halaman status menampilkan tahap berbahasa manusia
  dan memuat ulang otomatis saat selesai/gagal.
- Galeri klip: terurut Skor Hook, video bisa diputar (HTTP Range), alasan
  skor, hook line, durasi, potongan waktu, unduh MP4 1080×1920.
- Halaman kuota: terpakai/sisa/periode + rincian ledger per baris.
- Alat Hook teks: analisis heuristik instan (pertanyaan, angka, panjang,
  sapaan langsung, kata pemicu) + riwayat penilaian per akun.
- Bukti uji lokal (27/11): upload `test-input-beast.mp4` (180 dtk) →
  job selesai → 3 klip (skor 88,9 / 86,5 / 71,2) tampil di galeri dan bisa
  diunduh; video 12 detik → job gagal dengan pesan manusiawi → ledger
  menunjukkan charge −1 lalu refund +1 (saldo kembali utuh).

## Yang MASIH STUB / terbatas

- **Unduhan link YouTube**: `yt-dlp` tidak terpasang di VM ini dan YouTube
  memblokir unduhan dari VM (temuan tahap prototipe). Proyek link tetap
  bisa dibuat; job-nya gagal dengan pesan jujur + tanpa potongan kuota
  sampai downloader tersedia di server produksi.
- **Alat Hook teks** memakai skor heuristik lokal, bukan model AI penuh.
- Editor klip ringan (trim via transkrip, ganti template caption),
  unduh ZIP semua klip, brand kit, dan notifikasi email "klip siap"
  BELUM dibangun — itu langkah MVP berikutnya, bukan bagian fondasi ini.
- Login Google satu ketuk belum ada (blueprint menargetkannya sebagai
  jalur utama) — fondasi ini email + kata sandi dulu.
- QC visual berupa pemeriksaan struktural (status HTTP, isi dua bahasa,
  alur form ujung-ke-ujung, streaming Range) — tidak ada Chromium di VM
  ini untuk screenshot desktop/HP; uji visual perangkat nyata tetap wajib
  sebelum rilis publik (aturan tanpa cacat di blueprint §6/§11.5).

## Langkah persis menuju produksi

1. ~~Ambil connection string Neon~~ **SELESAI 27/11**: `DATABASE_URL`
   sudah terisi di `.env` (mode 600) dan app live di Neon via driver
   serverless HTTPS (lihat bagian Database). Di host produksi: salin
   `.env` secara aman, `npm install`, jalankan
   `node --env-file=.env server.js` — skema terbuat otomatis. Bila host
   produksi punya jalur TCP 5432 + TLS yang sehat, jalur `pg` juga bisa
   dipakai tanpa perubahan kode.
2. Pasang `yt-dlp` di server produksi (atau layanan unduh terpisah) agar
   jalur tempel link hidup.
3. Deploy: satu proses Node di belakang reverse proxy HTTPS (Vercel tidak
   cocok untuk proses render panjang — pakai VPS/host Node biasa);
   direktori `data/` (DB SQLite bila tanpa Neon, uploads, outputs) harus
   persisten; runner membutuhkan `ffmpeg`, Python venv prototipe, dan
   kunci Gemini di `~/.gemini-api-key` pada mesin yang sama.
4. Beli domain **hookforge.io** (terverifikasi kosong via RDAP 26/11;
   pembelian sengaja ditunda sampai menjelang rilis publik) dan arahkan
   DNS ke host.
5. Uji visual desktop + HP Android kelas menengah per halaman (aturan
   tanpa cacat) sebelum membuka pendaftaran publik.

## Struktur

```
server.js          rute + halaman (server-rendered, tanpa build step)
src/db.js          lapisan DB (Neon via serverless HTTPS / Postgres via pg, fallback SQLite)
src/strings.js     SEMUA string antarmuka ID + EN
src/i18n.js        resolusi bahasa (akun > cookie > Accept-Language)
src/auth.js        hash scrypt + sesi
src/quota.js       ledger kuota append-only
src/runner.js      antre job → hookclip.py → klip + metadata ke DB
src/multipart.js   parser upload streaming
src/hookscore.js   skor hook teks heuristik
src/views.js       layout, badge skor
public/style.css   tema terang, aksen bara api, responsif
data/              DB lokal, uploads/, outputs/ (data uji demo ada di sini)
```

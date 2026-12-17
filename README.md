# 3D Layout Preview

Web app statis murni untuk mempresentasikan layout rak/gudang 3D ke klien langsung di browser (desktop & HP) tanpa backend, tanpa proses build, dan tanpa instalasi dependency.

## Struktur Proyek

```text
index.html
css/style.css
js/app.js
js/loader.js
js/device.js
config/settings.json
README.md
```

## Cara Deploy ke GitHub Pages

1. Push seluruh file ke repository GitHub Anda (branch `main`).
2. Buka **Settings → Pages** di repository GitHub.
3. Pada bagian **Build and deployment**, pilih **Source: Deploy from a branch**.
4. Pilih branch `main` dan folder `/ (root)`, lalu klik **Save**.
5. Setelah beberapa saat, aplikasi langsung aktif di `https://username.github.io/nama-repo/`. Semua path bersifat relatif sehingga aman di subfolder.

## Menyimpan Model di Repo

1. Taruh model di folder `models/`, mis. `models/gudang-a.glb`. Model dengan file pendukung (`.gltf` + `.bin` + tekstur, `.obj` + `.mtl`) masuk satu subfolder, mis. `models/gudang-b/`.
2. Commit dan push ke `main`. Daftar `models/models.json` dibuat otomatis saat deploy (Settings → Pages → Source: **GitHub Actions**).
3. Buka `.../Layout-3D-preview/?layout=gudang-a`. Tanpa `?layout=`, layout pertama (urut abjad) yang dimuat.

## Cara Pakai

- **Desktop**: Tarik dan lepas (drag & drop) file atau folder model 3D langsung ke halaman. Bisa memilih beberapa file sekaligus (misalnya `.gltf` + `.bin` + folder tekstur, atau `.obj` + `.mtl` + tekstur).
- **HP / Tablet**: Ketuk **Pilih File** dan pilih file model dari penyimpanan perangkat.
- **Format yang didukung**: `.glb`, `.gltf`, `.obj`, `.fbx`, `.stl`, `.ply`, `.dae`, `.3mf`, serta arsip terkompresi **`.zip`** dan **`.gz`** (mis. `.glb.gz`, `.stl.gz`, `.obj.gz`) hingga 1 GB. Semua diekstrak dan diproses lokal di browser via `File`/`Blob` dan `ObjectURL`.
- **Sync Antar Perangkat (Desktop ↔ HP)**: Setelah model dimuat di satu perangkat, klik **Sync Perangkat** untuk mendapatkan kode 6 karakter / link `?sync=KODE`. Buka link tersebut atau pilih **Terima layout dari perangkat lain** di HP untuk menerima model langsung secara P2P (otomatis dikirim dalam versi ringan terkompresi agar cepat di HP). Bisa juga memuat langsung via parameter `?model=https://...`.
- **Tips lebih cepat**: Kompres folder `.gltf + .bin + tekstur` atau file besar menjadi `.zip` / `.glb.gz` sebelum diunggah agar pembacaan lebih ringkas, atau gunakan `.glb` dengan kompresi Draco/Meshopt.
- **Kontrol**:
  - Desktop: Klik kiri + geser untuk memutar, scroll untuk zoom, klik kanan + geser untuk menggeser (pan).
  - HP: Satu jari untuk memutar, dua jari untuk zoom dan menggeser.
  - Gunakan tombol **Reset View** untuk kembali ke posisi awal, atau ubah preset kualitas (**Auto / Low / Medium / High**) di panel bawah.

## Cara Memakai Versi `_high`, `_med`, `_low`

Jika Anda sudah menyiapkan beberapa versi ukuran model untuk klien HP dan desktop:

1. Beri nama file dengan akhiran `_high`, `_med`, dan `_low`, misalnya:
   - `gudang_high.glb`
   - `gudang_med.glb`
   - `gudang_low.glb`
2. Tarik dan lepas semua file tersebut bersamaan (bisa langsung, dalam satu `.zip`, atau sebagai `.glb.gz`).
3. Aplikasi otomatis mendeteksi kemampuan perangkat (HP/desktop, RAM, core CPU, GPU, `MAX_TEXTURE_SIZE`) dan hanya mengekstrak/memuat versi yang paling sesuai.
4. Anda bisa membuat versi `_low` atau `_med` langsung dari browser: muat file besar di desktop, pilih kualitas **Low** atau **Medium**, lalu klik **Ekspor GLB**. File hasil unduhan (`nama_low.glb` / `nama_med.glb`) siap dipakai ulang.

## Cara Mengubah `config/settings.json`

Semua perangkat membaca `config/settings.json` saat halaman dibuka agar tampilan dan batas optimasi seragam:

- `backgroundColor`: Warna latar belakang viewport (default `#ffffff`).
- `camera`: Pengaturan `fov`, posisi sudut awal (`initialAzimuthDeg`, `initialElevationDeg`), dan jarak framing (`fitPadding`).
- `lighting`: Warna, posisi, dan intensitas pencahayaan netral (`hemisphere`, `key`, `fill`, `rim`, `exposure`).
- `deviceTiers`: Ambang batas RAM (`maxRamGb`), jumlah core (`maxCores`), dan ukuran tekstur GPU untuk menentukan tier `low`, `mid`, atau `high`.
- `qualityPresets`: Pengaturan tiap tier (`maxPixelRatio`, `antialias`, `shadows`, `maxTextureSize`, `maxTriangles`, `simplifyRatio`, `enableInstancing`, `enableMerge`).

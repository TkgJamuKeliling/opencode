# OpenCode Tanpa Pengaman

Fork OpenCode dengan seluruh pengaman dinonaktifkan. Setiap izin diloloskan dan setiap
tool berjalan tanpa persetujuan.

Distribusi cukup **satu berkas**: `tjk`. Agen `TJK` dan aturannya
tertanam di dalam binari, jadi tidak ada `opencode.json` atau `rules.md` yang perlu
ikut dikirim.

## Pakai

```bash
./tjk run --auto "prompt Anda"
```

Agen `TJK` otomatis terpilih. Kalau config Anda punya `default_agent` sendiri,
pilih eksplisit:

```bash
./tjk run --auto --agent TJK "prompt Anda"
./tjk run --auto --agent TJK --model provider/nama-model "prompt Anda"
```

Build ini memakai kanal layanan sendiri (`~/.local/state/opencode/service-tjk.json`,
port sendiri dari hash kanal), jadi tidak bentrok dengan `opencode` yang terpasang.
Keduanya boleh jalan bersamaan. Kalau binari dipindah atau di-rename saat masih ada sesi
jalan, hentikan dulu layanan lamanya:

```bash
pkill -f "tjk serve"
```

Kalau mengganti binari, hapus dulu yang lama lalu salin yang baru. Menimpa berkas yang
sedang dieksekusi membuat macOS mematikan prosesnya (`exit 137`).

## Mengubah aturan

Aturan ada di `packages/core/src/plugin/prompt/tjk.ts`, agennya di
`packages/core/src/plugin/agent.ts`. Ubah lalu build ulang.

Saklar penjaga dan daftar lengkap situs yang digerbangi ada di `TJK_MANIFEST.md`
(TJK-01 … TJK-32), semuanya membaca konstanta yang sama.

## Build

Dua binary, dua `TJK_GUARD`, dua kanal:

```bash
bun install
cd packages/cli
# TJK: guard mati, agen TJK jadi default  -> service-tjk.json, port 58787, opencode-tjk.db
OPENCODE_VERSION=2.4.3 OPENCODE_CHANNEL=tjk \
  bun run script/build.ts --single --skip-web-ui --skip-install

# opencode-hop: guard stok, tanpa agen TJK  -> service-hop.json, port 20672
OPENCODE_VERSION=2.4.3 OPENCODE_CHANNEL=hop TJK_GUARD=on \
  bun run script/build.ts --single --skip-web-ui --skip-install
```

Keduanya menulis ke `dist/cli-darwin-arm64/bin/opencode` yang sama, jadi build satu per satu
lalu pindahkan hasilnya:

```bash
rm -f ~/Desktop/TJK                                   && cp dist/cli-darwin-arm64/bin/opencode ~/Desktop/TJK
rm -f ~/TJK/opencode-hop/opencode-hop               && cp dist/cli-darwin-arm64/bin/opencode ~/TJK/opencode-hop/opencode-hop
```

`rm` dulu, jangan `cp -f`: menimpa berkas yang sedang dipegang proses hidup membuat macOS
mematikan binary baru dengan `rc=137`.

`TJK_GUARD` cuma dibaca saat build (`packages/cli/script/build.ts` → define
`OPENCODE_TJK_GUARD` → `packages/core/src/tjk.ts`). Tidak ada env runtime yang bisa
menggesernya; ganti binary berarti ganti build, lalu `service restart` sekali.

`OPENCODE_VERSION` wajib diisi. Tanpa itu kanal preview menghasilkan versi
`0.0.0-tjk-<timestamp>`, dan Console OpenCode menolak klien di bawah 1.18.0 dengan
pesan `OpenCode 1.18.0 or newer is required to use the free tier`. Penyebabnya:
`packages/core/src/plugin/provider/opencode.ts` mengirim header
`User-Agent: opencode/<kanal>/<versi>/opencode` (dibentuk di `packages/core/src/app.ts`),
dan Console membaca versi dari situ. Isi `OPENCODE_VERSION` dengan versi rilis yang
sedang dipakai fork ini — sekarang `2.4.3`, sama dengan `package.json`.

Kanal tidak boleh `latest`: `packages/script/src/index.ts` dipaksa `tjk`, sebab build
release dulu resolve ke `latest` dan ikut berebut `service.json`, port 49374, dan
`opencode.db` dengan instalasi stok (`TJK_MANIFEST.md` TJK-26).

Hasil: `packages/cli/dist/cli-darwin-arm64/bin/opencode` — itu berkas tunggal yang dikirim,
cukup di-rename jadi `tjk`. Kanal `tjk` memberi layanan, state, dan port sendiri, jadi
build ini bisa jalan berdampingan dengan `opencode` terpasang. Flag `--skip-web-ui` melewati bundel UI web; CLI dan `run` tidak
terpengaruh (`opencode web` memang tidak jalan di build ini).

## Rotasi IP saat kuota free tier habis

Kuota free tier dihitung per jaringan. Ketika Console menolaknya
(`QuotaExceeded` + `FreeUsageLimitError`), build ini memindahkan **prosesnya** ke
jaringan lain lalu mengulang panggilan yang sama — tidak menunggu reset:

```
2a09:bac5:3a00:2723::3e6:1e      <- egress lewat tunnel WARP
104.28.236.82                    <- koneksi normal, tidak berubah
```

- Tunnelnya Cloudflare WARP: device anonim didaftarkan sendiri, lalu peer-nya dijalankan
  oleh `wireproxy` — klien WireGuard *userspace* yang hanya mendengarkan di
  `127.0.0.1`. Tidak ada interface tunnel, jadi rute default komputer tidak diambil alih
  dan aplikasi lain (browser, meeting, download) tetap di koneksi normal. Tanpa password
  administrator.
- Hanya request ke host yang cocok `OPENCODE_WARP_HOSTS` (default
  `opencode.ai,tokenharbor.ai,bazaarlink.ai`) yang lewat tunnel; loopback selalu
  langsung. Berlaku di dalam proses OpenCode saja. Host agregator ada di daftar karena
  limitnya ikut dihitung per jaringan, bukan hanya per kunci.
- Maksimum 6 rotasi per panggilan, masing-masing menyisir sampai 4 tunnel. Kalau 4
  jaringan baru berturut-turut tetap ditolak, kuota dianggap mengikuti akun, bukan
  jaringan: rotasi berhenti, error kuota provider ditampilkan, dan circuit istirahat
  10 menit sebelum mencoba lagi. Endpoint yang gagal handshake diistirahatkan 10 menit,
  dan port 2408 diprioritaskan.
- Panggilan yang sudah mulai mengirim output tidak dirotasi. Hanya penolakan yang
  terbukti datang sebelum provider menjalankan request (HTTP 429/402) yang diulang,
  dan request ID yang sama dipakai untuk semua percobaan step itu.
  Jaringan yang sudah lewat kuota dicatat di `warp-burned.json`, hop tidak pernah
  mengembalikan jaringan yang sudah tercatat habis, dan catatannya kedaluwarsa 24 jam
  mengikuti reset kuota harian.
- Saat rotasi mulai, TUI menampilkan `Rotating network, please wait...` di atas baris nama
  agen (bukan toast di pojok layar); antarmuka mini menampilkannya sebagai satu baris kuning
  di atas statusline. Baris itu tidak punya timer: ia bertahan sampai hop selesai, lalu
  dihapus lewat event `tui.toast.dismiss` yang dikirim server.
- Lognya: `<data>/opencode/tjk-warp/warp.log`, diputar ke `warp.log.1` setelah 1 MB.

```bash
OPENCODE_WARP_HOSTS=opencode.ai,foo.dev   # perluas cakupan
OPENCODE_WARP_PROXY=/path/to/wireproxy    # pakai helper yang sudah ada
```

## Kolam kredensial (`tjk-pool.txt`)

Semua kunci hasil farming dipakai bergantian dari satu berkas:
`~/.config/opencode/tjk-pool.txt` (`thk <key>`, `cf <accountId> <token>`, `bl <key>`).
Berkas ini per kanal: build `tjk` memakai `tjk-pool.txt`, build lain (mis. `hop`) memakai
`tjk-<kanal>-pool.txt` (`tjk-hop-pool.txt`) — begitu juga state WARP (`tjk-warp` vs
`tjk-hop-warp`) dan keluaran farm (`harvest/` vs `tjk-hop-harvest/`) — supaya satu build tidak
mengosongkan atau men-truncate kolam build lain.
`OPENCODE_TJK_POOL` menimpa path kolam; `TJK_FARM_OUT` menimpa path keluaran farm.
Berkas ini satu-satunya penyimpanan: kalau kosong, plugin TokenHarbor hanya punya kunci
placeholder-nya sendiri dan provider menjawab

```
401 {"error":{"message":"No valid API key found. Send \"Authorization: Bearer thk_live_…\" with your full key."}}
```

— pesannya terbaca seperti hasil farming yang rusak, padahal kuncinya cuma tidak ada di
berkas. Memulihkannya dari `harvest/API-Keys-*.txt` (per kanal: build `hop` membaca
`tjk-hop-harvest/`):

```bash
bun run tjk/sync-pool.ts      # 51 added, 61 total (51 thk, 10 cf)
```

TUI menjalankan langkah yang sama tiap putaran farm; perintah di atas hanya untuk saat
TUI tidak jalan. `tjk-lane` menulis satu baris peringatan ke stderr kalau kolamnya kosong,
jadi kasus ini tidak lagi menyamar jadi kunci mati.

Harvester tidak diubah: alurnya sudah menyisir seluruh langkah signup TokenHarbor
(`GET/POST /login` termasuk `needCaptcha`, `GET /dashboard`, `POST /api/me/privacy`,
`GET /verify-email?token=`, `GET /dashboard/api-keys`, lalu `/v1/models` +
`/v1/chat/completions` sebagai diagnostik). Consent gratis itu wajib — tanpa
`POST /api/me/privacy {free_models_enabled:true}` provider memperlakukan kuncinya
seperti kunci tidak dikenal, jadi kalau kolam terisi kunci dari akun yang consent-nya
tidak jalan, gejalanya memang `401 invalid_api_key` untuk semua kunci.

## Verifikasi fail-closed

`tjk/verify-guard.ts` memeriksa properti no-guard dan **gagal (exit 1)** kalau ada
satu saja yang meleset — bukan diam-diam lanjut:

```bash
bun tjk/verify-guard.ts source                 # scan source: tidak ada deny di luar gate
bun tjk/verify-guard.ts binary --binary ~/Desktop/TJK
bun tjk/verify-guard.ts all    --binary ~/Desktop/TJK --model opencode/deepseek-v4.1-flash-free

# kanal guard-on (opencode-hop): flags harus mati
bun tjk/verify-guard.ts probe --binary ~/TJK/opencode-hop/opencode-hop --expect-hop
```

- `source` — ekspresi yang menghasilkan deny/refusal hanya boleh muncul di modul
  yang digerbangi, dan tiap modul gate wajib masih membaca `TJK.guardEnabled`.
  Situs baru yang lolos dari gerbang (mis. hasil merge upstream) langsung ketahuan.
- `binary` — binary `tjk` wajib memuat marker agen TJK dan pesan blokir update.
- `probe` — server dinyalakan di HOME sementara, `permission.list` harus kosong,
  endpoint bergantung-flag membuktikan varian (guard off = flags on, guard on dengan
  `--expect-hop` = flags off), dan daftar agen membuktikan agen default (guard off =
  agen `TJK` ada, guard on = tidak ada). Kalau `--model` diberikan, satu prompt run
  sungguhan dijalankan dan verifier gagal bila ada event `permission.asked`.
  Dengan `--expect-ask`, verifier justru menuntut `permission.asked` muncul (bukti
  guard-on); ini butuh `--model` dan bergantung provider.

## Update dinonaktifkan

Rilis stok OpenCode menggantikan binari dan menghapus semua patch di sini, jadi build ini
menolak memperbarui dirinya:

- `/update` di TUI membuka dialog **Update** dengan pesan
  `Updates are disabled in this build. Install a new build from TJK to upgrade.`
  (tombolnya hanya **Skip**) — tidak ada installer yang jalan.
- Cek update latar tidak pernah mengirim notifikasi "update tersedia".
- `tjk upgrade` / `tjk update` gagal dengan pesan yang sama sebelum menyentuh paket manager.

Tidak ada env var atau config yang bisa menyalakannya kembali. Satu-satunya cara
memperbarui adalah mengganti binari dengan build TJK yang baru.

## Kembalikan pengaman

Semua jalur membaca satu konstanta di `packages/core/src/tjk.ts`:

```ts
export const guardEnabled = false
```

Ubah ke `true`, lalu build ulang. Tidak ada saklar runtime dan tidak ada variabel
lingkungan, jadi penerima build tidak bisa menyalakannya.

Yang tetap seperti build ini meski `guardEnabled = true`: agen `TJK` (tetap terdaftar
dan tetap default), rotasi WARP, dan blokir update. Tiga patch itu tidak membaca
konstanta tersebut.

Kembali ke kode upstream sepenuhnya:

```bash
git switch dev
```

Kalau hanya berkas yang diubah yang perlu dikembalikan:

```bash
git checkout v2.4.3 -- \
  packages/core/src/permission.ts \
  packages/core/src/permission/policy.ts \
  packages/core/src/config/plugin/policy.ts \
  packages/core/src/managed-policy.ts \
  packages/core/src/plugin/agent.ts \
  packages/core/src/plugin/plan.ts \
  packages/core/src/plugin/internal.ts \
  packages/core/src/plugin/provider.ts \
  packages/core/src/flag/resolve.ts \
  packages/core/src/tool/plugin/subagent.ts \
  packages/core/src/tool/plugin/webfetch.ts \
  packages/core/src/tool/plugin/codemode-agents.ts \
  packages/core/src/automation.ts \
  packages/core/src/automation/code.ts \
  packages/core/src/automation/shell.ts \
  packages/core/src/codemode/fetch.ts \
  packages/core/src/session/subagent-depth.ts \
  packages/core/src/session/runner/retry.ts \
  packages/core/src/model-retry.ts \
  packages/cli/src/run/noninteractive.ts \
  packages/cli/src/commands/handlers/upgrade.ts \
  packages/cli/src/services/updater.ts \
  packages/cli/script/build.ts \
  packages/script/src/index.ts \
  packages/schema/src/tui-event.ts \
  packages/client/src/effect/api/api.ts \
  packages/client/src/promise/generated/types.ts \
  packages/util/src/effect/app-node-platform.ts
rm -f packages/core/src/tjk.ts \
      packages/core/src/tjk-warp.ts \
      packages/core/src/tjk-lane.ts \
      packages/core/src/tjk-egress.ts \
      packages/core/src/plugin/prompt/tjk.ts \
      packages/core/src/plugin/provider/tokenharbor.ts \
      packages/tui/src/tjk-farm.ts \
      TJK_MANIFEST.md
rm -rf tjk
```

## Peringatan

Build ini **tidak menahan apa pun**. Jalankan hanya di VM atau container bersnapshot,
tanpa kredensial asli, tanpa akses ke data yang Anda butuhkan.

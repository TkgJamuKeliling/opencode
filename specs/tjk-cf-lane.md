# TASK — Lane Cloudflare (CF) sebagai provider model

**Repo:** `TJK/opencode`, branch `tjk-v2.4.3`. **Paket:** `core`, `tui`, plus satu titik di `util`.
**Status:** siap dikerjakan. Belum ada satu pun file yang diubah.

Pakai key Cloudflare (lane "CF") sebagai provider model, lengkap dengan daftar model, refresh
berkala, dan aturan gate/visibilitas. Bahasa kode mengikuti gaya yang ada.

---

## 1. Tujuan

1. **Lane konsumsi Cloudflare ("CF")** — key dari pool `cf <accountId> <token>`, rotasi round-robin
   per request, URL ditulis ulang ke endpoint Workers AI, header `Authorization: Bearer <cfut_...>`.
2. **Daftar model** — TH tetap dari katalog live (hanya free, label `TH-<nama>`), CF **tepat 2 model**
   statis dengan label `CF-...`, keduanya muncul di `/models`.
3. **Refresh berkala** agar daftar selalu mutakhir, tanpa mengubah model yang sedang dipilih user dan
   tanpa mengganti model di tengah request.
4. **Gate & visibilitas** — gate "prepare account" tetap TH-only, model CF disembunyikan bila key cf = 0.
5. **Cek tools sebelum farming** — Node + minimal satu browser; bila kurang, tampilkan LAYAR NOTICE dan
   JANGAN lanjut ke chat (hanya menggerbangi saat key TH masih 0).

---

## 2. Konteks yang sudah ada (jangan rusak)

- **`packages/core/src/tjk-lane.ts`** — sudah ada: parser pool (`thk`/`bl`/`cf`), `rotated()` per lane,
  `setFetchBodyRewrite` untuk `null -> ""` pada CF, dan `setFetchAuthFallback` yang sudah menulis ulang
  URL CF (`accounts/<id>/ai/`) + Bearer cfut_. Yang kurang: CF belum dipakai sebagai provider model dan
  belum dirotasi di attempt pertama.
- **`packages/core/src/plugin/provider/tokenharbor.ts`** — sudah mempublikasikan provider + model
  TokenHarbor dari katalog LIVE (`GET https://tokenharbor.ai/v1/models`), hanya `covered_by_plans` kosong,
  label `TH-<label>`, plus SEED fallback (`deepseek-v4.1-flash:free`, `deepseek-v4-flash:free`,
  `mimo-v2.6-flash:free`, `mimo-v2.5:free`).
- **`packages/core/src/plugin/provider/cloudflare-workers-ai.ts`** — provider stok (accountId -> baseURL
  workers). **Tidak disentuh** oleh task ini.
- **`packages/core/src/plugin/provider.ts`** — daftar registrasi plugin provider (tempat mendaftarkan yang baru).
- **`packages/tui/src/tjk-farm.ts`** — farm TokenHarbor + Cloudflare, goal per provider, `readyKeys()` =
  key TokenHarbor saja, `findNode()`, `FarmState.unavailable`.
- **`packages/tui/src/component/tjk-farm-gate.tsx`** — gate + `pickModel()` (default TH) + `FarmProvider`.
- **`packages/tui/src/app.tsx:1461`** — `<Show when={farm.state().ready} fallback={<TjkFarmGate />}>`.
- **`packages/tui/src/component/dialog-model-free.tsx` + `model-options.tsx`** — dialog `/models`, filter
  `isFreeModel(model)` = `cost.length > 0 && cost.every((c) => c.input === 0)`.
- **`packages/schema/src/model.ts`** — `Model.Info.default()` memberi `cost: []` (jadi TIDAK lolos
  `isFreeModel`); `Cost` = `{ input, output, cache: { read, write }, tier? }`.

---

## 3. Keputusan desain (hasil diskusi)

| # | Keputusan |
|---|---|
| 1 | Boleh mengubah `packages/util/src/effect/app-node-platform.ts` (melebarkan `authInject`). |
| 2 | Provider CF **baru**: id `cloudflare`, nama `Cloudflare`, label model `CF-`. `cloudflare-workers-ai` stok dibiarkan apa adanya. |
| 3 | Farm: aturan gate **tetap seperti sekarang** — gate lewat begitu ada minimal 1 akun TH. |
| 4 | LAYAR NOTICE hanya untuk TH = 0; deteksi browser mengikuti daftar yang sudah ada (Chrome/Edge/Brave/Chromium). |
| 5 | Model CF diset `cost` nol eksplisit supaya lolos `isFreeModel`. |
| 6 | Bila model TH yang dipilih hilang dari katalog baru: model itu ikut hilang, lalu **otomatis pilih model TH lain**. |
| 7 | `pickModel()` dibatasi: hanya jalan bila user **belum** punya pilihan model (resume dihormati). |
| 8 | Batas rotasi fallback memakai `AUTH_FALLBACK_LIMIT` yang ada (= 8). |
| 9 | Penempatan file & test seperti di bawah. |

---

## 4. Rencana implementasi per file

### 4.1 `packages/util/src/effect/app-node-platform.ts`

Saat ini `authInject(url, current)` hanya boleh mengembalikan **string Authorization**, sedangkan hanya
`authFallback` yang boleh mengembalikan `{ authorization, url }`. Karena accountId CF ada di URL, putaran
akun per request butuh tulis-ulang URL di **attempt pertama**.

- Lebarkan tipe `authInject` menjadi `(url, authorization) => AuthAlternate | undefined`
  (`AuthAlternate` sudah ada: `string | { authorization?, url? }`).
- Di jalur kirim: perlakukan nilai balik `authInject` seperti entry alternatif — bila berupa objek dengan
  `url`, kirim attempt pertama itu ke `url` yang baru, plus header hasilnya.
- Perilaku lama (string) tetap jalan apa adanya.
- Perbarui `packages/util/test/app-node-platform-auth-fallback.test.ts` (satu-satunya test yang menyentuh
  hook ini) untuk bentuk objek pada attempt pertama.

### 4.2 `packages/core/src/tjk-lane.ts`

- **Cursor terpisah per lane.** Ganti satu `poolCursor` dengan peta `{ thk: 0, bl: 0, cf: 0 }`; `rotated()`
  menerima nama lane. Putaran TH tidak lagi menggeser CF (dan sebaliknya).
- **CF di `setFetchAuthInject`.** Tambahkan cabang `CLOUDFLARE.test(url)` yang mengembalikan
  `{ authorization: "Bearer <token cf berikutnya>", url: url.replace(CLOUDFLARE, "$1<accountId>$3") }`
  dengan `accountId`+`token` dari entry pool yang sama. Ini yang membuat rotasi benar-benar per request.
- **`setFetchAuthFallback` CF** tetap: entry pool yang tersisa sebagai `{ authorization, url }`, dibatasi
  `AUTH_FALLBACK_LIMIT`. Bila pool cf kosong, kembalikan `undefined` (tidak ada yang bisa diputar).
- **`setFetchBodyRewrite`** CF: tidak berubah (`content: null -> ""`, join part teks).
- **`setFetchProxyFallback`**: CF tidak ikut (hop WARP hanya untuk aggregator/inference), kecuali kamu mau
  menambahkannya — **tidak** diminta task ini.

### 4.3 `packages/core/src/plugin/provider/cloudflare.ts` (BARU)

- Sumber kredensial: pool `cf <accountId> <token>` (baca file yang sama dengan lane; hormati
  `OPENCODE_TJK_POOL` dan default per-channel, pakai helper yang sudah ada di `tjk-lane.ts`/`tjk-farm.ts`).
- Bila `cf` = 0: provider tetap terdaftar tapi `models` = `[]` -> **tidak muncul di `/models`**.
- Bila `cf` >= 1: publikasikan provider + dua model:
  - id `@cf/qwen/qwen3.8-27b` -> nama `CF-Qwen3.8-27B`
  - id `@cf/google/gemma-4-26b-a4b-it` -> nama `CF-Gemma-4-26B-A4B`
- Spec tiap model = `{ ...Model.Info.default(ID, Model.ID.make(id)), name, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }], limit }`.
  - `cost` nol **wajib** agar lolos `isFreeModel` dan muncul di `/models`.
  - `limit.context` / `limit.output`: ambil dari entri katalog `cloudflare-workers-ai` untuk kedua id itu
    (fallback ke nilai default `Info.default`: 200000 / 32000).
- Provider info: `{ id, name: "Cloudflare", activation: "enabled", package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: workersEndpoint(<accountId pertama dari pool>), apiKey: "pool" } }`.
- **Jangan** memakai model yang punya `require_workers_paid` (mis. `@cf/deepseek-ai/deepseek-v4.1-flash-1017`,
  `@cf/zai-org/glm-5.3`, `@cf/thinkingmachines/inkling-2-small`). Cukup 2 id di atas.
- Tidak memakai `ctx.integration.transform` (tanpa connection; cukup `activation: "enabled"`).

### 4.4 `packages/core/src/plugin/provider/tokenharbor.ts`

- **Jangan ubah perilaku yang sudah benar**: label `TH-<nama>`, filter `covered_by_plans` kosong, SEED fallback.
- Tambahkan **snapshot mutable** daftar model; `ctx.provider.transform` membaca snapshot itu (bukan fetch
  langsung), lalu refresh menulis snapshot dan memanggil `ctx.provider.reload()`.
- Bila katalog gagal dibaca saat refresh: pakai daftar terakhir yang baik; SEED hanya bila belum pernah ada
  daftar yang baik.

### 4.5 `packages/core/src/plugin/provider/tjk-model-refresh.ts` (BARU)

Helper kecil yang dipakai kedua plugin (TH + CF):
- `interval()` = `OPENCODE_TJK_MODELS_REFRESH_MS` (default `600000`, minimum wajar mis. 5000).
- pemantau perubahan file pool (cek mtime tiap ~3-5 detik; panggil balik bila berubah).
- fiber scoped: refresh saat **startup**, tiap **interval**, dan saat **file pool berubah**.

Catatan: `ProviderRefresh.start` yang ada tidak dipakai karena ia butuh `IntegrationConnection`; provider
pool ini tidak punya connection.

### 4.6 `packages/core/src/plugin/provider.ts`

Daftarkan plugin CF baru di daftar registrasi (di sebelah `CloudflareWorkersAIPlugin`/`TokenharborPlugin`).

### 4.7 `packages/tui/src/tjk-farm.ts`

- **Cek tools sebelum farming**: `findNode()` (sudah ada) + deteksi browser baru yang meniru daftar
  `detectBrowsers()` milik harvester:
  - Linux/macOS: `google-chrome-stable`, `google-chrome`, `microsoft-edge-stable`, `microsoft-edge`,
    `brave-browser`, `brave`, `chromium`, `chromium-browser` (PATH + `/snap/bin`, `/usr/bin`,
    `/usr/local/bin`, `/opt`).
  - Windows: path Program Files / LOCALAPPDATA untuk Chrome, Edge, Brave, Chromium.
  - macOS: bundle di `/Applications` dan `~/Applications`.
  - **Chromium bawaan Playwright TIDAK dihitung** (harvester sendiri menolaknya).
- Bila `readyKeys() < min` (TH = 0) **dan** (Node tidak ada **atau** tidak ada browser): `emit({ done: true,
  blocked: true, error: <pesan> })` lalu **return** — jangan spawn child farm.
- Bila TH > 0: jangan diblokir (chat tetap boleh dibuka).
- Tambah `blocked?: boolean` pada `FarmState`.
- Hal yang **tidak** berubah: `readyKeys()` tetap TH-only, goal tetap 1000 per provider (`DEFAULT_GOAL`),
  urutan farm tetap "TH dulu, baru CF" seperti `ensure()` sekarang.

### 4.8 `packages/tui/src/component/tjk-farm-gate.tsx`

- Bila `state.blocked`: render **LAYAR NOTICE** (bukan bar "Please wait..."): jelaskan Node.js 20+ dan
  salah satu browser Chrome/Edge/Brave/Chromium, plus tautan pemasangan. **Jangan** panggil `proceed()`.
- `proceed()` tetap hanya saat `done && (ready || unavailable)`.
- **`pickModel()` dibatasi**: hanya jalan bila user **belum** punya pilihan model (mis. tidak ada entri
  `recent`/`favorite` di preferensi model) — supaya resume tidak ditimpa.
- Tambah **fallback model** (bagian 4.9).

### 4.9 Fallback saat model yang dipilih hilang

- Pantau daftar model (`data.location.model.list(location.ref)`); bila model yang sedang dipakai **tidak ada
  lagi**, pilih otomatis model TH free lain (utamakan `deepseek-v4.1-flash:free`, kalau tidak ada ambil
  model `TH-` pertama yang free).
- Ini satu-satunya jalan refresh boleh mengubah pilihan, dan **hanya** terjadi setelah model lama hilang.

---

## 5. ENV dan STATE

- Pool: `OPENCODE_TJK_POOL` / default per-channel (`tjk-pool.txt`, `tjk-<channel>-pool.txt`).
  Format baris: `thk <key>`, `cf <accountId> <token>`, `bl <key>`.
- Interval refresh: `OPENCODE_TJK_MODELS_REFRESH_MS` (default `600000`).
- Model default tetap TH `deepseek-v4.1-flash:free` (variant `max`). CF hanya opsi.

---

## 6. Kriteria terima (harus ada bukti test)

### 6.1 Unit test

| # | Yang diuji |
|---|---|
| 1 | Parsing baris `cf <accountId> <token>`. |
| 2 | Rotasi round-robin **terpisah** TH dan CF (cursor independen). |
| 3 | Tulis-ulang URL CF memakai accountId pool + header `Bearer cfut_` (termasuk attempt pertama). |
| 4 | Label `TH-<nama>` (hanya free) dan `CF-Qwen3.8-27B` / `CF-Gemma-4-26B-A4B`. |
| 5 | Filter TH: hanya model free; fallback SEED bila katalog gagal. |
| 6 | Model CF disembunyikan bila key cf = 0. |
| 7 | Refresh tidak mengubah model aktif dan tidak mengganti model saat request berjalan. |

Penempatan test:
- `packages/core/test/tjk-lane-pool.test.ts` dan `packages/core/test/tjk-lane-http-rewrite.test.ts` — perluas
  untuk cursor terpisah + URL/auth CF attempt pertama.
- `packages/core/test/plugin/provider-cloudflare.test.ts` (BARU) — 2 model, label, cost 0, hilang saat cf = 0.
- `packages/core/test/plugin/provider-tokenharbor.test.ts` (BARU) — filter free + SEED fallback, dengan
  **stub `HttpClient`** (layer Effect) supaya offline, tanpa jaringan.
- `packages/util/test/app-node-platform-auth-fallback.test.ts` — bentuk objek pada `authInject`.

### 6.2 Uji manual

- Dengan key cf valid: pilih `CF-Qwen3.8-27B` di `/models` -> request sukses, URL memakai accountId dari pool,
  header `Bearer cfut_`.
- Dengan cf = 0: model CF tidak muncul di `/models`.
- Default tetap TH `deepseek-v4.1-flash:free`.

---

## 7. Catatan / yang tidak boleh berubah

- **Perilaku TH yang sudah benar tidak diubah**: label `TH-`, filter hanya free, fallback SEED.
- `cloudflare-workers-ai` (provider stok) tidak disentuh; ia tetap ada dengan model katalognya sendiri.
  Model `@cf/...` di katalog semuanya **berharga**, jadi otomatis tidak muncul di `/models`.
- Ini "Cloudflare Workers AI", endpoint chat-completions OpenAI-compatible:
  `POST /client/v4/accounts/<accountId>/ai/v1/chat/completions`.
- "Free" Cloudflare bukan harga 0, melainkan kuota harian per akun — karena itu rotasi banyak akun cf
  adalah intinya.
- Gate "prepare account" tetap TH-only: key cf **tidak** memengaruhi gate.
- `resume` selalu menghormati model terakhir yang dipakai; gate tetap muncul bila TH = 0.
- Force default TH tidak mengunci user: user tetap bisa memilih model codex lain bila ia sudah punya akun codex.

## 8. Setelah selesai

- `bun run check` dari root repo (lint + typecheck kanonik).
- Jalankan test di direktori paket terkait, bukan dari root (guard `do-not-run-tests-from-root`).


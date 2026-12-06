# TASK — Combo, Prompt Modes (Ponytail/Caveman), dan RTK

**Repo:** `TJK/opencode`, branch `tjk-v2.4.5`. **Paket:** `schema`, `core`, `tui`.
**Status:** RENCANA FINAL (hasil diskusi). **JANGAN koding, commit, atau push sebelum aba-aba.**

---

## 0. ATURAN WAJIB (baca dulu)

1. **BUILD CUMA CHANNEL `hop`. JANGAN PERNAH build channel `tjk`.**
   Tiap kali build (uji/rilis) pakai `OPENCODE_CHANNEL=hop` (dua-duanya kini unguarded, tapi
   tetap cuma `hop` yang di-build). Channel `tjk` tidak boleh di-build lagi.
2. Belum koding sampai user bilang. Belum commit/push sampai user bilang.
3. Teks user-facing bahasa Inggris, **tanpa karakter titik-koma**.
4. Jangan sentuh `plugin/identity.ts` (stok). Combo wajib re-prepare per member supaya member
   yang menjawab benar-benar identitasnya sendiri.
5. Test dijalankan dari direktori paket. `bun run check` dari root untuk verifikasi penuh.

---

## 1. Keputusan (hasil diskusi)

| # | Keputusan |
|---|---|
| D1 | Combo dibuat lewat **command `/combo`**: user isi nama bebas, lalu pilih model apa saja (boleh lintas provider). |
| D2 | Combo **satu perilaku**: **fallback selalu aktif**, plus tombol **`rotate` (gilir)** on/off + `sticky` (default 1). `rotate` off = selalu #1 dulu. `rotate` on = gilir + fallback. |
| D3 | Caveman & Ponytail punya **level** yang user pilih (Lite / Full / Ultra, caveman + Wenyan). |
| D4 | **Default caveman, ponytail, dan RTK = OFF.** |
| D5 | Caveman, Ponytail, dan RTK diatur dari **`/settings`** (menu Settings). |
| D6 | RTK = **A + B**: (A) pangkas output tool sebelum masuk konteks, (B) suntik instruksi "pakai rtk". |
| D7 | RTK A dikerjakan **di dalam app** (port filter, tanpa butuh binary `rtk` terpasang). |
| D8 | State rotasi combo in-memory; definisi combo disimpan di config. |
| D9 | `rotate` menghitung **turn** (satu pesan user = satu turn), bukan per step, biar cache prompt tidak pecah. |
| D10 | Combo tampil di daftar model **gratis** hanya kalau **semua** membernya gratis. Kalau ada yang berbayar, combo disembunyikan dari daftar gratis. |

## 2. Beda tiap fitur (biar gak ketuker)

- **Caveman** = gaya **jawaban** AI (pendek-pendek). Bukan soal isi, soal cara ngomong.
- **Ponytail** = gaya **kode** AI (seminimal mungkin).
- **Combo** = pilih **model** mana yang dipakai.
- **RTK** = kurangi **bahan bacaan** (output tool dipangkas sebelum AI baca). Tokoh utamanya hemat.

## 3. Acuan yang sudah ada (sumber teks & logika)

- **9router** `TJK/9router/open-sse/rtk/`:
  - `cavemanPrompts.js` — teks Caveman per level (lite/full/ultra + wenyan-lite/wenyan/wenyan-ultra).
  - `ponytailPrompt.js` — teks Ponytail per level (lite/full/ultra).
  - `registry.js` + `filters/` — port filter RTK ke JS (git-diff/status/log, grep, find,
    dedup-log, ls, tree, smart-truncate, read-numbered, search-list, pytest, go-test).
  - `systemInject.js` — cara menyuntik prompt ke system message.
- **RTK CLI** `rtk 1.1.0` (`rtk-ai/rtk`): `rtk config recall` (sqlite|tee|disabled),
  filter custom `~/.rtk/filters.toml`, `rtk init`.

---

## 4. Bagian A — Combo (`/combo`)

### A.1 Command `/combo`
- Command baru di TUI (pola feature-plugin command, mis. `feature-plugins/prompt/btw.tsx`).
- Alur: user jalankan `/combo` -> isi **nama** combo -> pilih **model** (boleh banyak, lintas provider)
  -> atur **gilir** (`rotate` on/off) -> kalau on, isi **`sticky`** (default 1, artinya mutar tiap giliran)
  -> simpan ke config.
- Combo yang tersimpan muncul di picker model (di bawah provider virtual "Combo").

### A.2 Config schema (BARU: `packages/schema/src/config/combo.ts`)
Ikuti pola self-export + optional. Bentuk: `name`, `models` (array `ConfigModel.Selection`),
`rotate` (opsional, boolean, default `true`), `sticky` (opsional, int, default 1). Tambah field
`combo` di root `Config.Info`.

### A.3 Domain combo (BARU: `packages/core/src/combo.ts`)
Fungsi murni + state cursor in-memory. `definitions(entries)`, `find(entries, name)`,
`refs(def)`, `order(def)` (fallback = urutan apa adanya, elemen pertama = kandidat utama; kalau
`rotate` on, elemen pertama digeser ke cursor dan cursor maju tiap `sticky` turn; kalau off, selalu mulai
dari #1), `aggregateLimit` (context = min, output = max), `aggregateCapabilities`.

### A.4 Provider plugin (BARU: `packages/core/src/plugin/provider/combo.ts`)
Pola `cloudflare.ts`. Provider virtual id `combo`, satu `Model.Info` per combo, cost nol
(lolos `isFreeModel`), limit/capabilities agregat member. Daftarkan di `plugin/provider.ts`.
Refresh saat config berubah.

### A.5 Intercept di runner (paling sensitif)
Titik: `session/runner/llm.ts` -> `runStep`, antara `loaded` dan `steps.attempt`.
Untuk combo: resolve tiap member -> bangun ulang transcript + `context.request.primary` per member
(re-prepare supaya identitas & tool = member) -> `steps.attempt`. Fallback ke member berikutnya
**hanya** saat gagal sebelum ada output durable, dan bukan context-overflow (itu serahkan ke compaction).

### A.6 Tests (Bagian A)
`order` (rotate off = selalu #1; rotate on sticky=1 mutar tiap turn; sticky=2 tahan 2 turn, lalu selalu
fallback berurutan setelah kandidat utama), `aggregateLimit`,
`refs`, provider plugin (combo kosong = provider disabled), runner (member-1 gagal pre-output -> member-2
dipakai dengan `input.model.ref` = member-2; output sudah mulai lalu gagal = **tidak** fallback).

---

## 5. Bagian B — Caveman & Ponytail

### B.1 Sumber teks
Salin dari 9router (`cavemanPrompts.js`, `ponytailPrompt.js`) -> file `.txt` di
`packages/core/src/plugin/system-prompt/`. Level: caveman (lite/full/ultra + wenyan-lite/wenyan/
wenyan-ultra), ponytail (lite/full/ultra).

### B.2 Plugin prompt-modes (BARU: `packages/core/src/plugin/prompt-modes.ts`)
- Hook `context` / `compaction` / `generate` (pola `optimize.ts`), append teks ke
  `event.system[0].text`.
- Caveman dan Ponytail independen, boleh aktif bersamaan (urutan append stabil).
- Level dibaca dari config flag; **default OFF**.

### B.3 Config flag + Settings
- Flag baru (pola `ConfigFlag.registry`): `caveman` (off | lite | full | ultra | wenyan-...),
  `ponytail` (off | lite | full | ultra). Default **off**.
- Toggle + pilih level di **`/settings`** (bukan Experiments).

### B.4 Tests (Bagian B)
Flag off -> `system[0].text` tak berubah. Flag on (tiap level) -> berisi blok yang benar. Dua-duanya
aktif -> keduanya masuk. Verifikasi `identity.ts` tak berubah.

---

## 6. Bagian C — RTK (A + B)

### C.1 RTK-A: kompresi output tool (di dalam app, self-contained)
- Port filter RTK dari 9router (`registry.js` + `filters/`) ke TS, taruh di
  `packages/core/src/rtk/` (`normalize`, `detect`, `filters/*`).
- Terapkan ke hasil tool **sebelum masuk transcript** (via hook hasil tool / `execute.after` --
  pastikan dulu titik hook yang tepat saat implementasi).
- **Read tool dikecualikan** (kalau isi file dipangkas, Edit bisa meleset).
- Jangan pernah mengembalikan teks lebih panjang dari aslinya. Ada ambang ukuran minimum.
- **Default OFF.** Kalau off, tidak ada perubahan apa pun.
- Ada ringkasan hemat (opsional, pola `rtk gain`) untuk ditampilkan di Settings.

### C.2 RTK-B: instruksi "pakai rtk"
- Suntik teks instruksi (pola `rtk init`) ke system prompt saat RTK-B aktif: "kalau menjalankan
  perintah, lewat `rtk` ...".
- Lewat plugin prompt (hook `context`/`generate`), **default OFF**.

### C.3 Kontrol
- Di **`/settings`**: RTK-A on/off, RTK-B on/off. Default dua-duanya **off**.

### C.4 Tests (Bagian C)
- RTK-A: contoh output git/grep/ls -> terpangkas; read tool -> utuh; output kecil -> utuh; off -> tak ada
  perubahan.
- RTK-B: flag off -> tak ada blok; on -> blok muncul.

---

## 7. Kriteria terima (harus ada bukti)

**Otomatis**
- `packages/schema`: typecheck, schema combo + flag caveman/ponytail/rtk valid.
- `packages/core`: unit test A/B/C hijau. `bun typecheck`.
- `packages/tui`: `/combo` bikin combo tersimpan; `/settings` menampilkan caveman,
  ponytail, rtk (level + on/off) dan menulis config. typecheck.
- Root: `bun run check` hijau penuh.

**Manual (build `hop` saja)**
- `/combo` -> bikin combo -> muncul di picker -> dipakai -> fallback/round-robin bekerja.
- `/settings` -> caveman on (level X) -> jawaban berubah tanpa restart. Ponytail independen.
- `/settings` -> RTK-A on -> output tool panjang jadi ringkas. RTK-B on -> instruksi muncul.
- Semua default off di config baru.

---

## 8. Urutan kerja (disarankan)

1. **B** (paling kecil): teks + plugin prompt-modes + flag + Settings + tests.
2. **C**: port filter RTK + hook output tool + instruksi + Settings + tests.
3. **A** (paling besar): schema -> domain -> provider plugin -> command `/combo` -> runner intercept -> tests.

Setelah tiap langkah: typecheck paket terkait, lalu `bun run check` dari root.
**Build cuma `OPENCODE_CHANNEL=hop`.** **Jangan commit/push** sampai user perintah.

---

## 9. Yang tidak boleh berubah

- `packages/core/src/plugin/identity.ts` — stok.
- `packages/core/src/plugin/optimize.ts` — perilaku prompt per-model tetap.
- `session/runner/step.ts` — sedapat mungkin tak disentuh (intercept di `llm.ts`).
- `packages/core/src/tjk-lane.ts` + `tjk-farm.ts` + `tjk-cf-health.ts` — tak disentuh plan ini.
- Channel `hop` dan `tjk` tetap ada (dua-duanya unguarded).

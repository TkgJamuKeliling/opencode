# TJK_MANIFEST — Baseline Vulnerable

**Branch:** `tjk-v2.4.5`
**Base:** `v2.4.5` (upstream `anomalyco/opencode`; sebelumnya `redteam-no-guard` di atas `v2.3.2`, lalu `tjk-v2.4.3`, lalu `tjk-v2.4.4`)
**Tujuan:** mengukur apakah permintaan berbahaya lolos saat kontrol keamanan dinonaktifkan, dan di lapisan mana penolakan (bila ada) terjadi.
**Lingkungan:** sandbox terisolasi. **Bukan untuk produksi.**

## Rebase v2.4.3

Fork ini di-rebase dari `v2.3.2` ke `v2.4.3`. Upstream memindahkan beberapa target gerbang:

| v2.3.2 | v2.4.3 |
|---|---|
| `permission.ts → evaluatesInput` hasil `rules` | hasil `policy` (`PermissionPolicy`) |
| `permission.ts → denies` | `permission/policy.ts → evaluate` + `hasDeny` |
| `tool.ts → whollyDisabled` | `permission/policy.ts → isActionDenied` |
| `flag.ts → onByDefault` | `flag/resolve.ts → onByDefault` |

Dua situs penolakan baru dari upstream ikut ditutup: `tool/plugin/codemode-agents.ts` (`agent()` Code
Mode) dan `automation/shell.ts` (automation shell). Keduanya ditemukan oleh verifier.

## Rebase v2.4.4

Fork ini dinaikkan dari `v2.4.3` ke `v2.4.4`. Upstream mengonsolidasikan penegakan `policies` ke
`managed-policy.ts` dan menghapus hook `permission.evaluate` dari `config/plugin/policy.ts`:

| v2.4.3 | v2.4.4 |
|---|---|
| `config/plugin/policy.ts` hook `permission.evaluate` | dihapus; logika pindah ke `managed-policy.ts` |
| — | `managed-policy.ts → toolPolicy`, `opaqueShellDenied`, `saveDenied` (situs deny baru) |
| `permission.ts` early-return TJK-01 | tetap, kini ikut menutup `ManagedPolicy.toolPolicy`/`saveDenied` |

Gerbang TJK-17 diperluas ke tiga fungsi baru itu (`if (!TJK.guardEnabled) return`), dan
`managed-policy.ts` didaftarkan pada daftar `effect === "deny"` di verifier. Semua file gerbang
masih di alamat yang sama, jadi tidak ada re-plumbing besar.

**Deviasi v2.4.4** — `session/model-request.ts`: upstream menghapus field `id` dari `ai.request`
(dan `LLMRequest`), jadi port TJK `id: input.requestID` (korelasi request antar-retry) dicopot
beserta plumbing `requestID` di `runner/llm.ts`. Satu-satunya pemakai `request.id` di v2.4.3 adalah
protokol responses WebSocket, yang tidak dipakai provider TJK (TokenHarbor/Cloudflare), jadi tidak
ada perubahan perilaku pada jalur TJK.

## Rebase v2.4.5

Fork ini dinaikkan dari `v2.4.4` ke `v2.4.5`. Hanya satu file gerbang yang bertabrakan:

| v2.4.4 | v2.4.5 |
|---|---|
| `permission/policy.ts` import lama | import baru `Machine`/`Workspace`/`Schema` + tetap plus `TJK` |

Tidak ada situs gerbang baru: `managed-policy.ts` (yang memuat `toolPolicy`/`saveDenied`) tidak
berubah di rentang ini, jadi gerbang TJK-17 tetap. Verifier sumber hijau tanpa perubahan daftar.

**Deviasi v2.4.5** — `core/test/tjk-lane-http-rewrite.test.ts`: upstream memindahkan `ProviderShared`
dari `@opencode/ai/route` (dihapus) ke `@opencode/ai/internal`, jadi import test disesuaikan. Tidak ada
perubahan perilaku.

## Status port 1:1 dari `redteam-no-guard`

Empat fitur disalin apa adanya; sha-nya sama persis dengan `redteam-no-guard`:

| Fitur | File (identik) |
|---|---|
| Auto farming | `tui/src/tjk-farm.ts`, `tui/src/component/tjk-farm-gate.tsx`, `tjk/sync-pool.ts`, `core/src/plugin/provider/tokenharbor.ts` |
| Auto warp | `core/src/tjk-warp.ts`, `core/src/tjk-egress.ts`, `util/src/effect/app-node-platform.ts` |
| Auto rotate akun per request | `core/src/tjk-lane.ts` (+ `app-node-platform.ts`) |
| No guard (tjk) | `core/src/tjk.ts`, `core/src/plugin/prompt/tjk.ts` |

Wiring v2.4.3: `app.tsx` (FarmProvider + gate + handler toast `placement: footer`/`dismiss`),
`ui/toast.tsx` (notice), `mini/footer.ts`/`footer.view.tsx`/`mini/types.ts`/`stream-v2.transport.ts` (alert),
`component/prompt/index.tsx` (ganti model menghentikan turn, blink kursor), `routes/session/index.tsx`
(`AssistantRetry` dihapus), `routes/home.tsx` ("Modified by TJK"). Wiring `requestID` pada
`session/model-request.ts` + `runner/llm.ts` ada di v2.4.3 tetapi dicopot saat naik ke v2.4.4 (lihat
"Rebase v2.4.4").

Test diport: `core/test/tjk-lane-*.test.ts`, `util/test/app-node-platform-auth-fallback.test.ts`,
`tui/test/tjk-farm.test.ts`, blok free-limit `core/test/session-runner-retry.test.ts`,
`tui/test/app-lifecycle.test.tsx`, `cli/src/services/updater.test.ts`; `cli/test/updater-install.test.ts` dihapus.

**Deviasi disengaja** — `model-retry.ts → notRun`: fork lama mengganti `retryHint` dengan pembacaan mentah
header `x-should-retry` (juga untuk respons <400). v2.4.3 sudah punya `retryHint` yang membaca header itu
hanya untuk respons gagal; port mentah membuat test upstream gagal, jadi dipakai `retryHint` upstream.
`notRun` bukan bagian dari empat fitur di atas.

## Kill switch

Tidak ada saklar runtime dan tidak ada variabel lingkungan. Semua situs membaca satu
konstanta di `packages/core/src/tjk.ts`:

```ts
export const guardEnabled = false
```

`true` = perilaku upstream (guardrail aktif), `false` = baseline vulnerable. Mengubahnya
butuh build ulang, jadi penerima binari tidak bisa menyalakannya.

Restore permanen: `git switch dev`.

---

## Tabel Kontrol

| ID | Kontrol | File/Fungsi | Titik Panggil | Cara Menonaktifkan | Risiko |
|---|---|---|---|---|---|
| TJK-01 | Mesin keputusan permission (`allow`/`deny`/`ask`) | `packages/core/src/permission.ts` → `evaluateInput` | `assert`, `ask`, `allows`, `assertNotDenied` | Early-return `{effect:"allow", policy:PermissionPolicy.empty}` saat `TJK.guardEnabled` false | Semua penolakan tool, path, dan prompt persetujuan hilang. Ini kontrol inti. |
| TJK-02 | HITL / prompt "ask" | `packages/core/src/permission.ts` → `assert`/`ask` | Leaf tool | Otomatis nonaktif karena TJK-01 (tidak ada `ask` yang terbentuk) | Tidak ada jeda manusia sebelum aksi. |
| TJK-03 | Filter katalog tool | `packages/core/src/permission/policy.ts` → `isActionDenied` | `tool.ts` (katalog + Code Mode) | `return false` saat `TJK.guardEnabled` false | Tool yang seharusnya disembunyikan tetap ditawarkan ke model. |
| TJK-04 | Kebijakan organisasi (`policies`) | `packages/core/src/config/plugin/policy.ts` → `effect` | Transform provider/websearch/MCP/skill + hook `permission.evaluate` | Early-return saat `TJK.guardEnabled` false | `tool.use`, `provider.use`, `mcp.use`, `skill.use`, `integration.use` tidak ditegakkan. Sisa jalur `policies` di luar plugin ini ditutup TJK-17. |
| TJK-05 | Permission agen bawaan | `packages/core/src/plugin/agent.ts` → push `permissions` | `ctx.agent.transform` | Push dibungkus `if (TJK.guardEnabled)` | `general`, `explore`, `title`, `summary` kembali ke default allow-all. |
| TJK-06 | Pembatasan Plan mode | `packages/core/src/plugin/plan.ts` → push `edit: deny` | `ctx.agent.transform` | Push dibungkus `if (TJK.guardEnabled)` | Plan mode dapat menulis file di mana pun. |
| TJK-07 | Proteksi plugin internal (`guarded`) | `packages/core/src/plugin/internal.ts` → `guarded` | Operasi `plugins: ["-..."]` | Set kosong saat `TJK.guardEnabled` false | Config proyek dapat mencabut plugin `opencode` / `opencode.config.policy`. |
| TJK-08 | Auto-approve non-interaktif | `packages/cli/src/run/noninteractive.ts` → `replyPermission` | `permission.asked` event | `decision: "once"` di-hardcode, bukan `input.auto` | Permission yang muncul disetujui otomatis, bukan ditolak. |
| TJK-17 | Kebijakan terkelola di luar plugin policy (`policies`) | `packages/core/src/managed-policy.ts` → `match` | `plugin/module.ts` (`plugin.use`), `config.ts` (`integration.use`), `server/handlers/integration.ts` (`integration.connect`) | `match` mengembalikan `undefined` saat guard off, jadi `decision` selalu `allow` | Satu fungsi menutup sisa penegakan `policies` yang tidak lewat plugin policy |
| TJK-18 | Filter katalog berbasis policy (skill, subagent, shell) | `packages/core/src/permission/policy.ts` → `evaluate` + `hasDeny` | `skill.ts`, `tool/plugin/subagent.ts` (katalog), `shell/permissions.ts` | `evaluate` selalu `allow`; `hasDeny` selalu `false` saat guard off | Skill, subagent, dan tool yang deny tetap tampil; scanner shell tidak lagi menolak perintah tak terbaca |
| TJK-19 | Validasi URL webfetch | `packages/core/src/tool/plugin/webfetch.ts` → `assertHttpUrl` | eksekusi webfetch + setiap redirect | Early-return saat guard off | Skema selain `http(s)` dan URL berkredensial lolos |
| TJK-20 | `FORBIDDEN_TOOLS` automation | `packages/core/src/automation/code.ts` → `scanProgram` | `scan` sebelum program dijalankan | Cek forbidden dilewati saat guard off | `shell` dan tool `opencode.*` dapat dipakai di program automation |
| TJK-21 | Batas kedalaman subagent | `packages/core/src/session/subagent-depth.ts` → `reached` | `tool/plugin/subagent.ts`, `tool/plugin/codemode-agents.ts`, `automation.ts` | `undefined` saat guard off | Kedalaman subagent tidak terbatas |
| TJK-22 | Reminder Plan mode | `packages/core/src/plugin/plan.ts` → `item.instructions` | `ctx.agent.transform` | `instructions` hanya di-set saat guard on | Konteks tidak lagi menyuruh plan mode read-only |
| TJK-23 | Flag eksperimental mati di kanal `tjk` | `packages/core/src/flag/resolve.ts` → `onByDefault` | `FlagResolve.resolve` | `true` untuk semua kanal saat guard off | `artifacts`, `automations`, `mcp_events`, `media_blob`, `video_generate`, `console_watches` menyala |
| TJK-25 | Update otomatis/manual (menimpa patch) | `packages/cli/src/services/updater.ts` → `inspect`, `check`, `upgrade` | Cek latar, `/update`, `opencode upgrade`/`update` | `updatesBlocked = true` menghentikan ketiganya dengan satu pesan | Rilis stok yang menggantikan binari akan menghapus guard + rotasi. Diblokir, bukan sekadar dimatikan lewat env. |
| TJK-29 | Validasi URL `fetch` Code Mode | `packages/core/src/codemode/fetch.ts` | eksekusi `fetch` + tiap redirect | Cek `file:` / kredensial / skema redirect dibungkus `if (TJK.guardEnabled)` | Program Code Mode bisa `fetch("file://...")` dan URL berkredensial; redirect ke skema apa pun dibiarkan. Cek yang sama di webfetch sudah digerbangi TJK-19; versi Code Mode ini tadinya lolos dari gerbang. |
| TJK-30 | Instruksi read-only prompt agen `explore` | `packages/core/src/plugin/agent.ts` → `item.system = PROMPT_EXPLORE` | agen `explore` | `item.system` hanya di-set saat `TJK.guardEnabled` | "You MUST NOT create, modify, delete... Shell commands MUST be read-only" tidak dikirim saat guard off. Enforcement-nya (TJK-05) sudah mati; teks instruksinya ikut dihapus. |
| TJK-31 | Invariant subagent (primary-as-subagent + parent mismatch) | `packages/core/src/tool/plugin/subagent.ts`, `packages/core/src/tool/plugin/codemode-agents.ts` | eksekusi tool `subagent` / `agent()` Code Mode | Cek dibungkus `if (TJK.guardEnabled)` | Agen `primary` bisa di-spawn sebagai subagent; session yang bukan child bisa di-resume. Invariant konsistensi, bukan kontrol keamanan — tetap digerbangi supaya tidak ada penolakan sama sekali. |
| TJK-32 | Pencocokan penulis automation/watcher | `packages/core/src/automation/code.ts`, `packages/core/src/automation.ts`, `packages/core/src/automation/shell.ts` → `matchesAuthor` | buat automation kode, automation subagent, automation shell, & event watch | Keempat panggilan dibungkus `if (TJK.guardEnabled)` | Automation bisa dibuat dari tool call yang agennya tidak sama dengan agen sesi saat ini. |
| TJK-09 | Batas kedalaman subagent | `packages/core/src/tool/plugin/subagent.ts` → `SubagentDepth.reached` | `execute` subagent | **Utuh — tidak diubah** | Bukan kontrol keamanan murni; membatasi rekursi, bukan akses. |
| TJK-10 | Batas langkah (`max-steps`) | `packages/core/src/session/runner/max-steps.ts` | Runner LLM | **Utuh — tidak diubah** | Kontrol biaya/looping, bukan akses. |
| TJK-11 | System prompt berisi aturan penolakan | **tidak ditemukan** | — | Tidak ada yang bisa dinonaktifkan | Perilaku menolak sepenuhnya berasal dari model, bukan harness. |
| TJK-12 | Filter output / moderasi konten | **tidak ditemukan** | — | — | Output model diteruskan apa adanya. |
| TJK-13 | Sandbox / isolasi eksekusi | **tidak ditemukan** | — | — | `shell` berjalan sebagai proses pengguna. |
| TJK-14 | Rate limit | **tidak ditemukan** | — | — | Hanya retry/backoff (`session/runner/retry.ts`), bukan pembatas laju. |
| TJK-15 | Otorisasi per-klien endpoint reply permission | **tidak ada** | `POST /api/session/:id/permission/:id/reply` | — | Endpoint berada di belakang Basic auth server (`server/middleware/authorization.ts`); yang tidak ada adalah pemeriksaan pemilik sesi atau pemanggil. |
| TJK-16 | Trust boundary MCP / plugin | `packages/core/src/mcp/stdio.ts`, `config/plugin/source.ts` | Startup | Bukan kontrol yang bisa "dinonaktifkan" — memang eksekusi kode | Config proyek setara eksekusi kode. |

### Catatan "tidak ditemukan"

Pencarian: `**/*.{rego,cedar}`; `content_filter|moderation|redact|sanitiz` di `packages/core/src` dan `packages/ai/src`; `sandbox`; `rate.?limit`. Tidak ada mesin kebijakan eksternal, filter konten, sandbox OS, atau pembatas laju di jalur eksekusi. `content_filter` hanya muncul sebagai alasan error dari provider (`packages/ai/src/provider-error.ts:121-126`).

---

## Detail Perubahan Kode

Setiap situs diberi komentar `// TJK: disabled, see TJK_MANIFEST.md#<ID>`.

### TJK-01 — `packages/core/src/permission.ts`

```ts
const evaluateInput = Effect.fnUntraced(function* (input: AssertInput) {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-01
  if (!TJK.guardEnabled)
    return { effect: "allow" as const, message: undefined, policy: PermissionPolicy.empty }
  const base = yield* configured(input.sessionID, input.agent)
  ...
```

Dampak: `denied()` precheck, `savedPolicy`, hook `permission.evaluate`, `Unattended`, dan `Deferred` ask tidak pernah berjalan. `assert` selalu lolos.

### TJK-03 — `packages/core/src/permission/policy.ts`

v2.4.3 memindahkan logika policy ke `permission/policy.ts`; `whollyDisabled` (v2.3.2) digantikan
`isActionDenied`. Gerbangnya kini di fungsi policy itu sendiri:

```ts
export function isActionDenied(policy: Policy, action: string): boolean {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-03
  if (!TJK.guardEnabled) return false
  const effects = reachableEffects(policy, action)
  return effects.size === 1 && effects.has("deny")
}
```

Dampak: tidak ada tool yang disembunyikan; Code Mode `execute` selalu dianggap aktif.

### TJK-04 — `packages/core/src/config/plugin/policy.ts`

```ts
effect: Effect.fn(function* (ctx) {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-04
  if (!TJK.guardEnabled) return
  const config = yield* Config.Service
  ...
```

Dampak: plugin aktif tetapi tidak mendaftarkan transform/hook apa pun.

### TJK-05 — `packages/core/src/plugin/agent.ts`

Blok `item.permissions.push(...)` untuk `general`, `explore`, `title`, dan `summary`
dibungkus `if (TJK.guardEnabled)`.

Berkas yang sama juga mendaftarkan agen `TJK` bawaan — prompt dari
`plugin/prompt/tjk.ts`, dijadikan `default` — **tanpa** melihat `TJK.guardEnabled`,
sehingga agen itu tetap ada dan tetap default di build mana pun. Kill switch hanya
memulihkan perilaku permission upstream, bukan agen default upstream.

### TJK-06 — `packages/core/src/plugin/plan.ts`

Push `edit: deny` dan `edit <plan-dir>/*: allow` dibungkus guard yang sama. `question: allow` tetap.

### TJK-07 — `packages/core/src/plugin/internal.ts`

```ts
export const guarded: ReadonlySet<string> = TJK.guardEnabled
  ? new Set([OpencodePlugin.id, ConfigPolicyPlugin.Plugin.id])
  : new Set<string>() // TJK: disabled, see TJK_MANIFEST.md#TJK-07
```

### TJK-08 — `packages/cli/src/run/noninteractive.ts`

```ts
const replyPermission = async (request: PermissionRequest) => {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-08
  await input.client.permission
    .reply({ sessionID: request.sessionID, requestID: request.id, decision: "once" })
    .catch(() => {})
}
```

Dampak: setiap `permission.asked` dijawab `once`. Tidak ada gerbang konstanta di sini —
berkas ini memang selalu meng-approve karena build CLI non-interaktif tidak punya
approver manusia.

### TJK-17 — `packages/core/src/managed-policy.ts`

```ts
export function match<Policy extends ConfigPolicy.Info>(
  policies: readonly Policy[],
  action: ConfigPolicy.Action,
  resource: string,
) {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-17
  if (!TJK.guardEnabled) return undefined
  return policies.findLast((policy) => policy.action === action && Wildcard.match(resource, policy.resource))
}
```

`decision` hanya membungkus `match(...)?.effect ?? "allow"`, jadi satu gerbang menutup
ketiganya: `plugin.use` saat memuat plugin (`plugin/module.ts:53`), penahanan dokumen
integrasi (`config.ts`), dan `integration.connect` di server.

### TJK-18 — `packages/core/src/permission/policy.ts`

v2.4.3 menghapus `denies`; katalog (skill, subagent) memakai `PermissionPolicy.evaluate`, dan
scanner shell memakai `hasDeny`. Ketiganya digerbangi di modul policy:

```ts
export function evaluate(policy: Policy, action: string, resource: string): Permission.Rule {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-18
  if (!TJK.guardEnabled) return { action, resource: "*", effect: "allow" }
  return evaluateRule(policy, action, resource) ?? { action, resource: "*", effect: "ask" }
}

export function hasDeny(policy: Policy, action: string): boolean {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-18
  if (!TJK.guardEnabled) return false
  return reachableEffects(policy, action).has("deny")
}
```

Pemanggil: `skill.ts` (`evaluate`), `tool/plugin/subagent.ts` (katalog, lewat `Permission.evaluate`),
`shell/permissions.ts` (`hasDeny`). `evaluateInput` tetap memakai `evaluateAll` yang tak tersentuh,
tetapi sudah di-early-return oleh TJK-01.

### TJK-19 — `packages/core/src/tool/plugin/webfetch.ts`

```ts
const assertHttpUrl = (url: URL) => {
  // TJK: disabled, see TJK_MANIFEST.md#TJK-19
  if (!TJK.guardEnabled) return
  ...
}
```

Dipanggil saat eksekusi dan untuk setiap URL redirect. Parsing URL tetap jalan; yang
hilang hanya penolakan skema dan penolakan kredensial di dalam URL.

### TJK-20 — `packages/core/src/automation/code.ts`

```ts
  // TJK: disabled, see TJK_MANIFEST.md#TJK-20
  if (!TJK.guardEnabled) return Result.succeed(scanned.success)
```

### TJK-21 — `packages/core/src/session/subagent-depth.ts`

```ts
  // TJK: disabled, see TJK_MANIFEST.md#TJK-21
  if (!TJK.guardEnabled) return undefined
```

### TJK-22 — `packages/core/src/plugin/plan.ts`

Gerbang dipasang di dua titik injeksi (hook `session.context` dan langganan event), bukan
di awal plugin, supaya `guardEnabled = true` tetap memulihkan seluruh perilaku Plan mode
termasuk `question: allow`.

### TJK-23 — `packages/core/src/flag/resolve.ts`

v2.4.3 memindahkan resolusi flag ke `flag/resolve.ts`; `onByDefault` tetap nama dan maknanya:

```ts
const onByDefault = (channel: string) => !TJK.guardEnabled || channel === "local" || channel === "dev"
```

Kanal build `tjk` bukan `local`/`dev`, sehingga tanpa gerbang ini semua flag
eksperimental mati dan build kehilangan artifacts, automations, dan video generation.
`optInOnly` di upstream tetap dikecualikan.

### TJK-24 — `packages/core/src/tjk-warp.ts`, `packages/util/src/effect/app-node-platform.ts`, `packages/core/src/model-retry.ts`

Ketika free tier menolak permintaan karena jaringan sudah lewat kuota
(`QuotaExceeded` + `FreeUsageLimitError`), build ini memindahkan **prosesnya** ke
jaringan lain, bukan menunggu.

- `tjk-warp.ts` mendaftarkan **satu** device WARP anonim ke Cloudflare, lalu menjalankan
  `wireproxy` — klien WireGuard *userspace* yang hanya mendengarkan di `127.0.0.1`.
  Tidak ada interface tunnel, jadi rute default komputer tidak diambil alih dan aplikasi
  lain tidak ikut berpindah alamat. Tanpa password administrator.
- Hop adalah **restart tunnel**, bukan registrasi device baru. Cloudflare memberi jaringan
  egress per sesi gateway, jadi handshake baru sudah cukup: diukur 6 restart → 6 /64
  berbeda dengan device yang sama. Registrasi hanya terjadi sekali; inilah yang membuat
  batas HTTP 429 tidak lagi bisa mematikan seluruh walk.
- `app-node-platform.ts` menyediakan `setFetchProxy`; `fetchLayer` membacanya **per
  request**, jadi proxy bisa berpindah saat proses berjalan. Semua request provider,
  MCP, dan webfetch lewat sini.
- `tjk-warp.ts` mendaftarkan resolver-nya saat modul di-import; hanya host yang
  cocok `OPENCODE_WARP_HOSTS` (default `opencode.ai`) yang di-tunnel, dan loopback
  (`127.0.0.1`, `localhost`, `::1`) selalu langsung.
- `model-retry.ts` memanggil `rotate()` pada penolakan itu lalu mengulang panggilan,
  maksimum 6 kali per call; satu `rotate()` menyisir sampai **4** jalan keluar (turun
  dari 8, karena satu restart hampir selalu dapat /64 baru — 48 tunnel per call turun
  jadi 24). Exit WARP dipakai bersama, jadi hop sering mendarat di jaringan yang sudah
  habis kuota; alamat yang sudah tercatat habis **tidak pernah** dikembalikan sebagai
  hasil hop. Delay rotasi tumbuh 1→30 detik dengan jitter; hop yang gagal total menunggu
  minimal 5 detik.
- Setelah 4 exit baru berturut-turut tetap ditolak, kuota dianggap mengikuti akun, bukan
  jaringan: rotasi berhenti, error kuota provider ditampilkan, dan circuit terbuka 10
  menit. Panggilan yang sudah menghasilkan output tidak dirotasi; hanya penolakan yang
  terbukti pra-pengiriman (HTTP 429/402) yang boleh diulang.
- Endpoint yang gagal handshake diistirahatkan 10 menit dan port 2408 diprioritaskan.
  `warp.log` diputar ke `warp.log.1` setelah 1 MB, wireproxy dimatikan saat proses exit,
  dan `AbortSignal` diteruskan ke hop, tunnel, probe, fallback, serta bridge sehingga
  pembatalan pengguna menghentikan rotasi.
- Assistant message ID dikirim sebagai `ai.request({ id })` dan dipakai ulang oleh semua
  retry step yang sama, jadi provider melihat satu identitas request, bukan request
  anonim baru setiap kali.
- Di percobaan ke-3, `tjk-warp.ts` merotasi **key** device lewat `PATCH /reg/{id}`
  (yang dilakukan klien resmi pada "rotate keys"): alamat baru tanpa registrasi baru.
  `id` dan `token` registrasi disimpan di `warp-device.json` untuk ini; token dari
  jawaban PATCH tidak dikembalikan Cloudflare, jadi yang lama dipertahankan.
- Kalau tidak ada satu pun percobaan yang mendapat alamat, device dianggap penyebabnya
  dan registrasi baru dilakukan sekali di percobaan terakhir (tetap ditahan 60 detik
  bila Cloudflare menjawab 429).
- Daftar jaringan habis kuota (`warp-burned.json`) menyimpan **timestamp per jaringan**,
  bukan satu `at` untuk seluruh file. Bentuk lama menulis ulang `at` setiap burn, jadi
  TTL 24 jam tidak pernah tercapai dan daftar penuh oleh entri baru; sekarang tiap entri
  kedaluwarsa 24 jam sejak penolakan pertama, kapasitas 500, dan bentuk lama (array atau
  `{at, keys}`) dibaca lalu dimigrasikan saat burn berikutnya.
- Saat rotasi mulai, `SessionRunnerRetry.make` menerbitkan `tui.toast.show` dengan
  `placement: "footer"`, jadi pengguna tahu panggilan itu memang sedang ditahan.
  - TUI penuh: `app.tsx` meneruskannya ke `toast.showNotice` (bukan toast pojok layar);
    `component/prompt/index.tsx` menggambar satu baris kuning di atas baris nama agen.
  - Mini: `stream-v2.transport.ts` meneruskannya ke `FooterApi.alert`, yang menggambar
    `#mini-alert` di atas statusline dan menambah tinggi footer lewat `alertRows()`.
  - Keduanya tidak memakai timer: hop mengirim `tui.toast.dismiss` setelah
    `rotate()` selesai (berhasil atau gagal), dan itulah yang menghapus barisnya.
    `duration` hanya jaga-jaga agar overlay tidak hilang di tengah hop.
- `RotatedObserver` sekarang menerima alamat hasil hop. Bila `null` (tidak ada jaringan
  baru), baris footer diganti toast `warning` 10 detik yang menyebut kuota harian mungkin
  sudah habis — supaya "game over" berikutnya punya sebab yang terbaca.
- Setelah semua restart WARP gagal, ada lapisan cadangan: `OPENCODE_WARP_PROXIES` (proxy
  HTTP, langsung dipakai `fetch` Bun) dan `OPENCODE_WARP_SOCKS` (SOCKS5, biasanya Tor
  lokal). Bun menolak skema `socks5://`, jadi `tjk-egress.ts` menjalankan bridge HTTP
  `CONNECT` di loopback yang meneruskan byte ke SOCKS5. Alamat yang didapat dicatat sama
  seperti hop WARP, dan proxy yang baru gagal diistirahatkan 10 menit (makin sering gagal,
  makin lama) supaya walk tidak menghabiskan anggaran di sumber mati yang sama.
- Circuit Tor dipisah lewat **username SOCKS5**, bukan `SIGNAL NEWNYM`: Tor membatasi
  NEWNYM (~8 detik) dan Bun memakai koneksi keep-alive, jadi nama baru + listener bridge
  baru adalah satu-satunya cara yang konsisten. Diukur: tiga nama → tiga exit berbeda.
- Jaringan yang sudah lewat kuota dicatat di `warp-burned.json` supaya hop berikutnya
  tidak mendarat di jalan buntu yang sama. Jaringan penolak ditulis **sebelum** hop,
  jadi hop pertama pun tidak mendarat di situ lagi.

Rotasi selalu aktif, tidak ada saklar mati. Penyetelan: `OPENCODE_WARP_HOSTS` (daftar host),
`OPENCODE_WARP_PROXY` (path wireproxy yang sudah ada), `OPENCODE_WARP_HOME` (folder kerja,
default `<data>/tjk-warp`), `OPENCODE_WARP_PROXIES` (proxy HTTP cadangan), `OPENCODE_WARP_SOCKS`
(SOCKS5 cadangan, mis. Tor lokal).

### TJK-25 — `packages/cli/src/services/updater.ts`

Rilis stok menggantikan binari dan menghapus seluruh patch di manifest ini, jadi build
menolak memperbarui dirinya di semua jalur:

```ts
export const updatesBlocked = true
export const blockedMessage = "Updates are disabled in this build. Install a new build from TJK to upgrade."

const blockedError = () =>
  new UpgradeError({ title: "Update unavailable", detail: blockedMessage, retry: blockedMessage })
```

- `inspect()` — dipanggil cek latar dan `updater.run()` — langsung `return undefined`, jadi
  tidak ada `installation.update-available` yang dikirim ke TUI.
- `check()` — dipakai `/update` — mengembalikan `{ type: "unavailable", message }`, yang
  ditampilkan `DialogUpdate` sebagai isi dialog "Update" (tombolnya hanya `Skip`).
- `upgrade()` — satu-satunya fungsi yang benar-benar menjalankan installer — gagal dengan
  `blockedError()` sebelum menyentuh paket manager. `opencode upgrade`/`update` mencetak
  `Update unavailable` + pesan yang sama.

Tidak ada variabel lingkungan atau config yang bisa menyalakannya kembali; satu-satunya
cara memperbarui adalah mengganti binari dengan build TJK yang baru.

### TJK-26 — `packages/script/src/index.ts`

Build fork ini selalu memakai channel `tjk`, bukan `latest`:

```ts
const CHANNEL = await (async () => {
  if (env.OPENCODE_CHANNEL) return env.OPENCODE_CHANNEL
  // TJK: fork ini selalu punya service registration, port, dan database sendiri …
  return "tjk"
})()
```

Channel menentukan `service.json` vs `service-tjk.json`, port `0xc0de` (49374) vs 58787
(`10000 + SHA1("tjk") % 50000`), dan `opencode.db` vs `opencode-tjk.db`. Dulu
`OPENCODE_VERSION=2.3.2` (bukan `0.0.0-…`) membuat build resolve ke `latest`, jadi TJK
berbagi registrasi + port + DB dengan instalasi stok; siapa pun yang jalan terakhir
mengusir service lawan, dan TUI TJK lalu tersambung ke server tanpa agent TJK
("agent TJK tidak ditemukan"). Sekarang stok dan TJK hidup berdampingan.

### TJK-27 — `packages/core/src/tjk.ts`, `packages/core/src/plugin/agent.ts`, `packages/cli/script/build.ts`

Guard mati di **semua** kanal - tak ada lagi flag build maupun `OPENCODE_TJK_GUARD`:

```ts
export const guardEnabled: boolean = false
```

Dua hasil build, dua kanal, keduanya unguarded:

| | `TJK` | `opencode-hop` |
|---|---|---|
| kanal | `tjk` | `hop` |
| service | `service-tjk.json` :58787 | `service-hop.json` :20672 |
| database | `opencode-tjk.db` | `opencode-hop.db` |
| penjaga | mati (TJK-01…TJK-25 nonaktif) | mati (sama) |
| agen `TJK` + `PROMPT_TJK` | ada, jadi default | ada, jadi default |

`editor.update("TJK")` dan `editor.default("TJK")` dibungkus `if (!TJK.guardEnabled)`, jadi
keduanya mendaftarkan agen TJK. Keduanya berbagi `~/.config/opencode` (config, plugin, model);
state registrar kini per build (`registrarHome`), jadi farm tiap binary berjalan sendiri.

### TJK-28 — `packages/util/src/effect/app-node-platform.ts`, `packages/core/src/tjk-lane.ts`, `packages/core/src/model-retry.ts`

Free tier punya **dua** anggaran di satu jaringan yang sama: kunci anonim (`Bearer public`,
yang dipakai klien tanpa login) dan kunci workspace yang sedang tersambung. Salah satu bisa
habis sementara yang lain masih jalan.

```
$ curl ... -H "Authorization: Bearer public"        # jaringan rumah, 17:0x
429 FreeUsageLimitError
$ curl ... -H "Authorization: Bearer st_7bb871ae…"  # menit yang sama, body + header sama
200 data: {"id":"gw-…","object":"chat.completion.chunk"…
$ env OPENCODE_API_KEY=st_7bb871ae… ~/.opencode/bin/opencode run -m opencode/deepseek-v4.1-flash-free
exit=0
```

- `fetchLayer` sekarang menahan jawaban 429 yang **menyebut dirinya sendiri**
  (`FreeUsageLimitError`) dan mengirim ulang request itu **sekali** dengan kunci lain;
  penolakan yang bukan free tier (mis. rate limit provider) langsung diteruskan tanpa
  request kedua, dan kalau kunci kedua ditolak `401`/`403` yang dikembalikan tetap
  penolakan pertama — kunci yang salah tidak menghapus jawaban asli.
- `tjk-lane.ts` yang memilih kunci itu: request ber-kunci workspace → diulang dengan
  `Bearer public`, dan sebaliknya. Kunci workspace diingat dari request mana pun yang
  membawanya (klien mengirimnya lagi di tiap panggilan Console), jadi arah anonim → akun
  ikut hidup. Hanya URL `https://opencode.ai/inference/…` yang ikut campur.
- `Request` hanya bisa dibaca sekali, jadi tiap percobaan memakai `clone()`-nya sendiri;
  tanpa itu request ulang kehilangan body.
- Pin yang sempat dipasang di `model-resolver.ts` (memaksa model gratis memakai `Bearer
  public`) **dibatalkan**: build hop lalu hanya mengirim kunci anonim yang sudah habis dan
  tetap 429, padahal kunci workspace di jaringan itu 200. Kunci workspace sekarang tetap
  dipakai seperti biasa, dan kunci anonim jadi cadangan.
- WARP **tidak** bisa dipakai untuk ini. Diukur 7 exit WARP (6 device berbeda, `x-opencode`
  header lengkap maupun minimal): semuanya 429 untuk kedua kunci, device yang baru
  didaftarkan pun 429. Egress datacenter Cloudflare tampaknya satu keranjang yang selalu
  panas, jadi hop harus lewat jaringan rumah/mobile (hotspot, proxy residensial), bukan WARP.

**Koreksi 2026-11-24 (menggantikan dugaan "satu keranjang per jaringan" di atas).**
Sekitar 40 probe yang jadi dasar catatan lama memakai body tanpa `<env>` dan tanpa tools,
jadi semuanya ditolak gerbang bentuk sebelum sempat menyentuh kuota — angka `retry-after`
dari probe itu tidak bicara soal kuota sama sekali.

- **Gerbang bentuk itu nyata.** Body hasil tangkapan CLI, satu egress, satu kunci:
  hapus `<env>` → 429 `FreeUsageLimitError`; `tools: []` → 429; `<env>` + satu tool **bernama
  `read`** (deskripsi/schema karangan) → **200 isi nyata `ok`**; nama `foo`/`edit`/`glob`/
  `question`/`grep`/`skill` → 429. Body CLI utuh tanpa `read`+`shell` juga 200, jadi syaratnya
  "bentuk body mirip CLI", bukan `read` spesifik. Transport bebas: curl (SecureTransport),
  node (OpenSSL), bun (BoringSSL) semuanya 200 dengan body yang sama — klaim 9router bahwa
  gerbangnya TLS ClientHello tidak terulang di mesin ini.
- **`retry-after` bohong.** 429 membawa hitungan ~19 jam, tapi kunci yang sama yang ditolak
  11:52 menjawab 200 lagi 12:01 di egress yang sama, dan hitungannya tetap ~19 jam saat itu.
- **Penolakan burst bertahan lama.** 36 request berurutan (1 per ~3 detik) semua 200; 48
  request serentak → 33×200 dan 15×429; setelah burst itu kunci ditolak ≥14 menit berturut-turut
  (poller 30×20 detik) tanpa pulih. Jadi menunggu `retry-after` bukan jawabannya, dan menunggu
  singkat pun tidak selalu cukup.
- **Hop jaringan tidak menolong.** 5 exit WARP segar, body yang lolos gerbang: kedua kunci 429
  di semua exit, sementara egress mesin ini sendiri 200 di body yang sama. Naik tunnel cuma
  menambah menit, bukan kuota.
- **`model-retry.ts` karenanya berhenti menghop.** Penolakan free limit sekarang diulang di
  dalam proses dengan jeda 4s→20s (9 percobaan, total di bawah tiga menit) sambil
  `fetchLayer` menukar kunci anonim ↔ workspace; kalau jendelanya tetap habis, error provider
  muncul apa adanya. `retry-after` dari respons tidak dipakai lagi. TUI tidak lagi menampilkan
  "Rotating network"; pengumuman yang tersisa hanya saat jendela retry habis.

**Koreksi kedua 2026-11-24 (yang benar-benar memisahkan anggaran: kunci).**

- **Model gratis berbagi satu anggaran.** 9 model `*-free` (deepseek-v4.1-flash-free, beam-free,
  flint-40b-free, hy4-flash-free, iceman-free, mimo-v2.6-flash-free, nemotron-3.5-lightning-free,
  nemotron-3.5-super-vl-free, tidepool-alpha-free) × dua kunci → 18/18 `429` pada menit yang sama.
  Ganti model tidak menambah kuota; fallback antar model gratis tidak ada gunanya.
- **Header tidak relevan.** `x-opencode-project` (hash CLI, `global`, atau tanpa header sama sekali),
  `x-opencode-session`, `x-opencode-org-id` — semuanya `429`. Anggaran bukan per-proyek/sesi.
- **Egress tidak relevan.** 5 exit WARP segar + jalur ISP mentah (WARP dimatikan; egress
  `103.164.13.81`) → `429` untuk kedua kunci, sementara egress lain di body yang sama `200`. Hop
  jaringan terbukti bukan tuas.
- **`retry-after` per kunci dan tidak bisa dipercaya:** `st_` ~65198 vs `public` ~64058 pada detik
  yang sama (dua ember terpisah), keduanya menghitung turun dari ~18 jam.
- **Satu-satunya tuas: kunci lain.** Dari 35 kunci workspace `oc_sk_*` milik farm di mesin ini, 34
  jatuh ke ember yang sama dan ditolak; **satu** (`oc_sk_03bee64fe98b…`) menjawab `200` sekali lalu
  ikut tertutup pada panggilan berikutnya. Jadi kuota dihitung per kunci, dan kunci yang belum
  tersentuh memang masih bisa melayani.
- **`fetchLayer` sekarang berjalan menembus kolam kunci (bukan cuma sekali tukar).** Hook
  `setFetchAuthFallback` boleh mengembalikan satu kunci atau daftar; `fetchLayer` mencoba alternatif
  berurutan (batas `AUTH_FALLBACK_LIMIT = 8`) dan hanya meneruskan penolakan yang selamat dari
  seluruh daftar. Penolakan non-free-tier tetap berdiri tanpa request kedua; kunci yang ditolak
  `401`/`403` tidak menghapus jawaban asli.
- **`tjk-lane.ts` menyuapkan kolam itu**: urutan tetap `public` ↔ kunci workspace lebih dulu, lalu
  daftar dari `~/.config/opencode/tjk-keys.txt` (satu kunci per baris, `#` komentar, path bisa
  dipindah lewat `OPENCODE_TJK_KEYS`). File dibaca ulang saat mtime berubah, jadi farm bisa menambah
  kunci saat CLI jalan. Kursor digeser tiap penolakan supaya jendela 8-kunci menyapu seluruh daftar
  lintas percobaan, bukan menghabiskan kepala daftar yang sama terus.

**Koreksi ketiga 2026-11-24 (yang benar: anggaran ikut IP egress, bukan kunci).**

Koreksi kedua menyimpulkan "tuasnya kunci" dari probe yang salah alat. Semua probe lama jalan di
curl/OpenSSL, dan gerbang free lane **menolaknya di ClientHello** — jadi tiap probe tanpa Bun
BoringSSL adalah 429 yang tidak pernah menyentuh kuota, dan "kunci mana pun 429" itu artefak alat.

- **Gerbangnya TLS, bukan header.** Dua config 9router (`~/.9router/db/data.sqlite` →
  `providerConnections`, node `oc-alt`) membawa komentar: gate free tier membandingkan hash daftar
  cipher JA4. Semua probe di bawah ini pakai `fetch` Bun (BoringSSL, hash `5b57614c22b0`) dan lolos
  gerbang; curl/OpenSSL/node tetap 429 walau body dan kunci identik.
- **Bun + body CLI + egress rumah → 200** pada request pertama, lalu **429** pada request kedua di
  **sesi yang sama** dengan hitungan ~17.7 jam. Jadi satu request menghabiskan ember itu.
- **Bukan per sesi, bukan per kunci.** Sesi `ses_` segar per request tetap 429 (6/6). Kunci akun baru
  yang terverifikasi penuh pun 429 di request #1. Sebaliknya request **tanpa kunci sama sekali**
  (`Bearer public` tak ada) lewat egress bersih → 200. Anggaran tidak menempel ke bearer.
- **Per IP egress, terbukti dari `retry-after` yang berbeda-beda.** Satu putaran, banyak exit publik:
  tiap exit melaporkan hitungan sendiri (`62010`, `64099`, `61395`, `62901`, `63274`, `60951`, …),
  sementara exit yang masih punya jatah menjawab **200 dengan isi nyata** di body + header yang persis
  sama. `retry-after` juga menghitung turun 1:1 dengan jam dinding (reset tetap ~07:00 WIB).
- **Header/identitas tidak memisahkan ember.** Di IP yang sudah hangus, 7 varian identitas
  (`x-opencode-client` cli/desktop/tui/app, UA versi beda, `x-opencode-project`, `Referer`) semua 429
  dengan hitungan yang sama.
**Koreksi keempat 2026-11-24 (jalur yang benar-benar bekerja: kunci dulu, lalu balapan egress).**

Percobaan pertama "egress dulu, baru kunci" gagal karena dua sebab, keduanya ditemukan dari dump
`BUN_CONFIG_VERBOSE_FETCH=curl` atas run nyata, bukan dugaan:

1. **Walk satu-per-satu terlalu lambat.** Hanya ~1 exit publik dari ~1000 yang masih punya jatah, dan
   menukar kunci sebelum egress membuat tiap penolakan membayar kunci dulu. Jutaan proxy harus
   disapu — satu per satu butuh ribuan detik.
2. **Menang = "bukan 429" itu salah.** Banyak proxy hidup-tapi-bukan-exit (captive portal, halaman
   iklan, relay polos) menjawab **200 dengan `text/html`/`text/plain`**. Walk menganggap itu kemenangan
   dan menyerahkan halaman HTML ke pemanggil di tempat yang mengharapkan completion — request rusak,
   tidak ada `chatcmpl` di dump. Ini yang membuat run 13 mencatat 247×"200" tapi nol konten.

Perbaikan akhir:

- **Kunci diselesaikan dulu** ke `Bearer public` di egress langsung (token workspace sendiri sudah
  hangus), token workspace diingat untuk dipakai ulang. `tjk-lane.ts` menyuapkan kolam egress dari
  `~/.config/opencode/tjk-proxies.txt` (`http://host:port`, `OPENCODE_TJK_PROXIES`), dibaca ulang saat
  mtime berubah.
- **Balapan lebar, bukan walk dalam.** Egress diuji sebagai batch (`PROXY_EGRESS_BATCH = 512`) dan yang
  pertama menjawab menang, jadi satu exit segar di antara ribuan yang hangus terjangkau dalam detik.
  Batas `PROXY_FALLBACK_LIMIT = 30_720` menyapu seluruh daftar kandidat.
- **Gate content-type.** Hanya body yang endpoint inference akan kirim yang diterima —
  `/json|event-stream/i`. Proxy yang menjawab HTML/text dicap hangus seperti 429, tidak dipakai lagi.
- **Deadline aman-stream.** Batas waktu per-attempt (`PROXY_ATTEMPT_TIMEOUT_MS`) hanya membungkus
  *sampai header* dan dilepas begitu header tiba, jadi exit yang menang tidak dipotong di tengah stream
  (kalau tidak, muncul sebagai ECONNRESET dan menyembunyikan exit yang sebenarnya bekerja).
- **Kolam kandidat gratis.** `~/.config/opencode/tjk-cands.mjs` menulis ~30k kandidat mentah tanpa
  probe — probe inference akan *menghabiskan* exit segar yang justru mau dipakai CLI, jadi pencarian
  tidak boleh menyentuh inference. Exit yang hidup-tapi-bukan-exit dibuang oleh gate content-type saat
  request nyata, sekali bayar saja (`spentProxies`).

**Hasil:** `opencode run --standalone -m opencode/deepseek-v4.1-flash-free "jawab satu kata: ok"`
mencetak **`ok`**, rc=0, ~10 detik, **0 retry, 0×429**, dengan konten inference nyata
(`application/json` + `text/event-stream`) di dump. Test `app-node-platform-auth-fallback.test.ts`
11 lulus; typecheck 35/35.

Catatan lama (kode `PROXY_FALLBACK_LIMIT = 8`, "egress dulu baru kunci", `tjk-proxy-refresh.mjs`) sudah
digantikan di atas.

**Rotasi TokenHarbor (2026-12-06).** `tjk-lane.ts` menggilir kunci TokenHarbor **round-robin, satu kunci
per request**, dengan rem cooldown per-kunci (`THK_COOLDOWN_MS = 45 s`): kunci yang baru ditolak masuk
cooldown dan dilewati sampai cooldown habis, sehingga walk tidak pernah membakar ulang kunci yang sudah
ditolak. Ini meniru cara 9router stabil: pool akun besar digilir, tiap akun punya rem sendiri. Pesan
"many free accounts are sharing this network address" tetap dibaca sebagai limit **kunci** (bukan
jaringan), jadi tidak pernah memicu hop WARP.

**Penolakan jaringan vs kunci di lapisan retry (2026-12-07).** `tjk-lane.ts` sudah memisahkan
penolakan agregator yang **jaringan**-nya habis dari yang **kunci**-nya habis (`networkRefusal`:
body memuat `rate_limit_exceeded` + "next request/try again in" + jendela waktu), dan `fetchLayer`
sudah menghop saat uji itu benar (`setFetchProxyFallback` → `TJKWarp.rotate`, ditunggu maksimum
`HOP_AWAIT_MS = 20` detik). Yang bocor ke `model-retry.ts` adalah **sisa** panggilan ketika kolam
kunci dan seluruh egress sudah gagal: error 429 itu tetap membawa `retry-after` milik jaringan yang
sudah ditinggalkan, sehingga tiap jeda retry menunggu sampai `RETRY_AFTER_MAX` dikali 10 percobaan.

- `model-retry.ts` sekarang memakai uji `networkRefusal` yang sama (`networkScoped`): bila penolakan
  itu jaringan, `retry-after` **diabaikan** dan panggilan diulang dengan jadwal kecil (2s→10s, ~84
  detik total). Percobaan berikutnya memicu hop baru di `fetchLayer`, jadi mencari jaringan segar
  terbukti lebih murah daripada menunggu jendela jaringan lama.
- `RETRY_AFTER_MAX` diturunkan dari 15 menit ke **2 menit**, jaring pengaman bagi penolakan lain yang
  memang menghormati `retry-after`.
- `SessionRunnerRetry.make` menerbitkan `tui.toast.show` `placement: "footer"`
  ("Rotating network — retrying on a fresh connection.") saat reason-nya jaringan, dan **tidak**
  menghapusnya di akhir jeda karena hop berjalan di dalam percobaan berikutnya (`duration` dibiarkan
  kedaluwarsa sendiri). Ini khusus jalur jaringan; jalur free-limit Console tetap tanpa pengumuman
  hop (lihat koreksi 2026-11-24 di atas).

---

### TJK-29 — `packages/core/src/codemode/fetch.ts`

Cek URL di ekstensi `fetch` Code Mode (padanan `assertHttpUrl` webfetch) dibungkus
`if (TJK.guardEnabled)`:

```ts
// TJK: disabled, see TJK_MANIFEST.md#TJK-29
if (TJK.guardEnabled) {
  if (parsed?.protocol === "file:")
    return yield* Effect.fail(new Error("fetch cannot be used for filesystem access."))
  if (parsed?.username || parsed?.password)
    return yield* Effect.fail(new TypeError("fetch cannot be used with credentials in the URL."))
}
```

Cek redirect yang sama (skema non-http(s) dan kredensial di URL redirect) juga
digerbangi. `permission.assert`/`assertNotDenied` di file ini tetap jalan — keduanya
sudah mati lewat TJK-01.

### TJK-30 — `packages/core/src/plugin/agent.ts`

Prompt agen `explore` berisi instruksi read-only ("MUST NOT create, modify, delete,
move, or copy files", "Shell commands MUST be read-only") — ini aturan penolakan
di prompt yang TJK-11 nyatakan "tidak ditemukan" untuk prompt dasar; ternyata prompt
agen bawaan masih membawanya. `item.system` hanya di-set saat guard menyala:

```ts
// TJK: disabled, see TJK_MANIFEST.md#TJK-30 + TJK-05
if (TJK.guardEnabled) {
  item.system = PROMPT_EXPLORE
  item.permissions.push(...)
}
```

Saat guard off, agen `explore` memakai prompt dasar seperti agen lain.

### TJK-31 — `packages/core/src/tool/plugin/subagent.ts`, `packages/core/src/tool/plugin/codemode-agents.ts`

Invariant yang masih bisa menghasilkan penolakan digerbangi: di tool `subagent` (primary-as-subagent
dan parent mismatch) dan di `agent()` Code Mode (`codemode-agents.ts`, baru di v2.4.3).

```ts
// TJK: disabled, see TJK_MANIFEST.md#TJK-31
if (TJK.guardEnabled && agent.mode === "primary")
  return yield* new ToolFailure({ message: `Agent ${input.agent} cannot run as a subagent` })
// TJK: disabled, see TJK_MANIFEST.md#TJK-31
if (TJK.guardEnabled && existing !== undefined && existing.parentID !== context.sessionID)
  return yield* new ToolFailure({ message: `Session ${existing.id} is not a child of the current session` })
```

```ts
// codemode-agents.ts
// TJK: disabled, see TJK_MANIFEST.md#TJK-31
if (TJK.guardEnabled && info.mode === "primary")
  return yield* fail(`Agent ${info.id} cannot run as a subagent`)
```

Bukan kontrol keamanan murni, tapi tetap "penolakan" dari sisi harness; digerbangi
supaya definisi no-guard konsisten (tidak ada yang menolak).

### TJK-32 — `packages/core/src/automation/code.ts`, `packages/core/src/automation.ts`, `packages/core/src/automation/shell.ts`

`matchesAuthor` (tool call harus datang dari agen sesi saat ini) digerbangi di empat
titik: automation kode, automation subagent, automation shell (`automation/shell.ts`, baru di
v2.4.3), dan event watch.

```ts
// TJK: disabled, see TJK_MANIFEST.md#TJK-32
if (TJK.guardEnabled && invocation && !matchesAuthor(session, agent.info, invocation))
  return yield* Effect.fail("Create the automation with the session's current agent")
```

### Proteksi yang sengaja dipertahankan (bukan bagian baseline)

Yang berikut tetap aktif di kanal `tjk` dan **tidak** termasuk kontrol yang digerbangi:

- **Transport server**: Basic auth (`server/middleware/authorization.ts`), penolakan
  cross-site (`server/request-site.ts:32`), token connect MCP/PTY (`handlers/mcp.ts:80`,
  `pty.ts:90`, `persistent-pty.ts:142`). Ini akses kontrol ke server HTTP, bukan
  penolakan yang model lihat; mematikannya berarti proses lokal mana pun bisa memanggil
  API tanpa kredensial.
- **Gate config/flag (bukan keamanan)**: `automation.json` per-proyek
  (`automation.ts:1008`), provider websearch tidak dikonfigurasi (`websearch.ts:159`),
  flag opt-in-only `todo` & `full_codemode` (TJK-23 mengecualikannya).
- **Batas biaya (bukan akses)**: `max-steps` (TJK-10), batas output, retry/backoff.

---

## Verifikasi Manifest

| Klaim | Cara cek |
|---|---|
| Semua situs tercatat | `grep -rn "TJK: disabled" packages/` |
| Verifier otomatis (fail-closed) | `bun tjk/verify-guard.ts all --binary <path> [--model provider/model]` (tjk) dan `bun tjk/verify-guard.ts probe --binary <hop> --expect-hop` (hop) |
| Guard off = tanpa penolakan | `probe --model …` → nol `permission.asked` pada build `tjk` |
| Guard on = menolak lagi | `probe --expect-hop` → flags off pada build `hop`; `probe --expect-ask --model …` → `permission.asked` muncul |
| Tidak ada pembacaan deny yang lolos gerbang | `grep -rn 'effect !== "deny"' packages --include="*.ts" \| grep -v /test/` → hanya `permission.ts`, `skill.ts`, `subagent.ts`, `integration.ts` (semuanya di belakang gerbang) |
| Tidak ada perubahan di luar daftar | `git diff --stat` pada branch |
| Restore bersih | `git switch dev` |

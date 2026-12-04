# Audit Keamanan: Konfigurasi & Penegakan Permission

| Field | Nilai |
|---|---|
| Repositori | `opencode` (`/Users/zainalmuttaqien/TJK/opencode`) |
| Commit | `7633c3039666857adb3bc22bff0af44fb3b3ad21` |
| Tanggal commit | 2026-11-17 07:31:45 +0000 |
| Subjek commit | `test(core): remove Code Mode flag coverage (#64387)` |
| Tanggal audit | 2026-11-17 |
| Sifat | Statis, read-only. Tidak ada perubahan kode. |
| Bahasa | Indonesia |

---

## Ringkasan Eksekutif

1. Ada **dua sistem berbeda** yang sering tertukar:
   - `permissions` — aturan per-tool `allow`/`deny`/`ask`, bisa diubah pengguna dan per-sesi.
   - `policies` — kebijakan organisasi/managed, hanya `allow`/`deny`, menang atas konfigurasi file.
2. `permissions` **bukan sandbox**. Keputusan dibuat secara terpusat, tetapi penegakan dilakukan per-leaf. Registry tool tidak mengotorisasi apa pun; tool yang lupa memanggil `Permission.assert` akan lolos.
3. Default agen adalah **allow-all** kecuali `read` pada `.env`. Agen bawaan yang membatasi diri (`explore`, `title`, `summary`, `plan`) dapat dilonggarkan oleh `permissions` tingkat atas pada config pengguna.
4. Beberapa jalur eksekusi kode berada **di luar** model permission: MCP `command`, plugin npm/lokal, Code Mode `execute`, dan tool tanpa assert.
5. Mode Plan **tidak** membatasi `shell`, berbeda dengan klaim `README.md:92`.
6. Otorisasi path bersifat **leksikal**; operasi konten mengikuti symlink final. Ini memungkinkan pembacaan/penulisan ke luar project tanpa prompt `external_directory`.
7. Keputusan `ask` dapat diselesaikan oleh klien mana pun yang dapat menjangkau server; tidak ada otorisasi per-klien pada endpoint reply.

---

## Metodologi & Batasan

**Dilakukan:**
- Pembacaan langsung kode runtime (`packages/core/src`, `packages/schema/src`, `packages/cli/src`).
- Penelusuran simbol: `Permission`, `permissions`, `policies`, `assert`, `whollyDisabled`, `guarded`.
- Pemeriksaan sistematis pemanggilan `Permission.assert` pada seluruh `packages/core/src/tool/plugin/*.ts`.
- Pencarian berkas kebijakan khusus (`**/*.{rego,cedar}`).

**Tidak dilakukan:**
- Eksekusi runtime / uji bypass langsung. `bun` tidak terpasang pada lingkungan audit.
- Pengujian platform Windows.
- Audit dependensi pihak ketiga.

**Prinsip pelaporan:**
- Hanya klaim yang didukung kode; setiap klaim menyertakan `path:line`.
- Bila tidak ditemukan, ditulis **"tidak ditemukan"** beserta cakupan pencarian.
- Kode runtime diprioritaskan di atas dokumentasi; diskrepansi dilaporkan eksplisit.

---

## Bagian 1 — Inventaris Konfigurasi

### 1.1 Nama berkas dan lokasi

Nama berkas konfigurasi (`packages/core/src/config/discovery.ts:12`):

```ts
export const names = ["opencode.json", "opencode.jsonc"]
```

Kandidat per direktori (`discovery.ts:82`):

```ts
const candidates = [".claude", ".agents", ".opencode", ...names.toReversed()]
```

Direktori sistem (`discovery.ts:28-32`):

| Platform | Path |
|---|---|
| darwin | `/Library/Application Support/opencode` |
| win32 | `%ProgramData%\opencode` |
| lainnya | `/etc/opencode` |

MDM macOS (`discovery.ts:35-40`):

```
/Library/Managed Preferences/<user>/ai.opencode.managed.plist
/Library/Managed Preferences/ai.opencode.managed.plist
```

Berkas global: `<global.config>/opencode.json[c]` (`discovery.ts:116-120`).
Berkas proyek: hasil penelusuran ke atas dari `location.directory` (`discovery.ts:78-81`, `:144-151`).
Berkas eksplisit: `options.file` (mis. `--config`) (`discovery.ts:142`).
Konten inline: `OPENCODE_CONFIG_CONTENT` (`config.ts:291-302`).

### 1.2 Urutan muat final

`packages/core/src/config.ts:367-377`:

```ts
return [
  ...managedPolicies,
  ...integrated,
  ...wellknownDocuments.flat(),
  ...globalSupplementary,
  ...explicit,
  ...direct,
  ...projectSupplementary,
  ...content,
  ...managedSettings,
]
```

Komentar desain (`config.ts:305-312`):

> "Managed settings load last so they override everything, and MDM preferences outrank the system directory as in V1. Policies evaluate in reverse load order, so managed policies split off and load first to keep final file-based authority."

Arti:
- **Settings**: entri paling akhir menang (`Config.latest`, `config.ts:28`).
- **Policies**: entri paling awal menang (`ManagedPolicy.statements` membalik lalu `findLast`).

### 1.3 Prioritas efektif

| Sistem | Menang → kalah |
|---|---|
| Settings | `managedSettings` → `OPENCODE_CONFIG_CONTENT` → project `.opencode/` → `direct` (file proyek) → `explicit` (`--config`) → global → well-known/integration → `managedPolicies` |
| `policies` | `managedPolicies` → integration/well-known → global → explicit → direct → project → content → managedSettings |
| `permissions` | session → per-agent config → top-level `permissions` → built-in plugin → default schema |

Implikasi:
- Konfigurasi proyek **tidak dapat** menimpa `permissions`/`policies` yang dipasang admin melalui managed settings — **kecuali** melalui mekanisme push yang dijelaskan di C-3.
- `policies` dari managed selalu menang; ini adalah kontrol satu arah (hanya memblokir).

### 1.4 Kunci konfigurasi terkait keamanan

`packages/schema/src/config.ts`:

```ts
permissions: Permission.Ruleset.pipe(optional).annotate({
  description: "Ordered tool permission rules applied to agent tool use",
}),                                                                  // :58-60
policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
  description: "Ordered policies controlling access to providers, tools, and integrations",
}),                                                                  // :61-63
```

Kunci lain yang relevan: `agents`, `mcp`, `plugins`, `skills`, `instructions`, `default_agent`, `experimental.subagent_depth`.

### 1.5 Berkas kebijakan khusus

**Tidak ditemukan.**

| Yang dicari | Hasil | Cakupan pencarian |
|---|---|---|
| `*.rego` | tidak ditemukan | glob seluruh repo |
| `*.cedar` | tidak ditemukan | glob seluruh repo |
| `security.json` | tidak ditemukan | `ConfigDiscovery` hanya membaca `opencode.json`/`opencode.jsonc` |
| `policy.yaml` | tidak ditemukan | idem |
| Mesin kebijakan eksternal (OPA, Cedar, dsb.) | tidak ditemukan | pencarian simbol & import |

Env var konfigurasi yang diamati: `OPENCODE_CONFIG_CONTENT` (`config.ts:291-302`). **Tidak ditemukan** env var khusus kebijakan keamanan.

---

## Bagian 2 — Model Permission

### 2.1 Skema

`packages/schema/src/permission.ts`:

```ts
export const Effect = Schema.Literals(["allow", "deny", "ask"])          // :56
export const Rule = Schema.Struct({
  action: Schema.String,
  resource: Schema.String,
  effect: Effect,
})                                                                        // :60-64
export const Ruleset = Schema.Array(Rule)                                 // :66
```

Request (`:26-40`): `sessionID`, `action`, `resources[]`, `save[]?`, `metadata?`, `source?`, `message?`.
Reply (`:42`): `"once" | "always" | "reject"`.

### 2.2 Semantik evaluasi

`packages/core/src/permission.ts:94-104`:

```ts
export function evaluate(action: string, resource: string, ...rulesets: Permission.Ruleset[]): Permission.Rule {
  return (
    rulesets
      .flat()
      .findLast((rule) => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource)) ?? {
      action,
      resource: "*",
      effect: "ask",
    }
  )
}
```

Sifat:
1. **Last-match menang.** Urutan array menentukan prioritas.
2. **Fallback `ask`.** Bukan `allow`, bukan `deny`.
3. `action` dan `resource` sama-sama di-glob.

### 2.3 Pencocokan wildcard

`packages/core/src/util/wildcard.ts:3-13`:

```ts
export function match(input: string, pattern: string) {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized)
}
```

- `*` → `.*`, `?` → `.`
- Regex **anchored** (`^...$`) sehingga `*.env` tidak cocok dengan `foo.env.bak`.
- Backslash dinormalisasi ke `/` — konsisten lintas platform.
- Flag `s` (dotall): `*` dapat melintasi newline.

### 2.4 Perakitan ruleset

`permission.ts:175-180`:

```ts
const configured = Effect.fnUntraced(function* (sessionID: SessionSchema.ID, agentID?: Agent.ID) {
  const session = yield* sessions.get(sessionID)
  if (!session) return yield* new SessionErrors.NotFoundError({ sessionID })
  const agent = yield* agents.resolve(agentID ?? session.agent)
  return merge(agent?.permissions ?? missingAgentPermissions, session.permissions ?? [])
})
```

`missingAgentPermissions` (`permission.ts:20`):

```ts
const missingAgentPermissions: Permission.Ruleset = [{ action: "*", resource: "*", effect: "deny" }]
```

Urutan push aktual (rendah → tinggi prioritas):

| # | Sumber | Lokasi |
|---|---|---|
| 1 | Default schema agen | `packages/schema/src/agent.ts:46-50` |
| 2 | Plugin agen bawaan | `packages/core/src/plugin/agent.ts`, `plugin/plan.ts` |
| 3 | `permissions` top-level, di-push ke **semua** agen | `packages/core/src/config/plugin/agent.ts:71-73` |
| 4 | `agents.<id>.permissions` | `config/plugin/agent.ts:102-104` |
| 5 | `session.permissions` | digabung saat evaluasi, `permission.ts:179` |

### 2.5 Precheck deny dan saved rules

`permission.ts:201-227`:

```ts
const evaluateInput = Effect.fnUntraced(function* (input: AssertInput) {
  const rules = yield* configured(input.sessionID, input.agent)
  if (denied(input, rules)) return { effect: "deny" as const, rules }
  const all = [...rules, ...(yield* savedRules())]
  const effects = input.resources.map((resource) => evaluate(input.action, resource, all).effect)
  const effect: Permission.Effect = effects.includes("ask") ? "ask" : "allow"

  const event = yield* hooks.trigger("permission", "evaluate", { ... effect })
  const unattended = yield* Unattended
  if (event.effect !== "ask" || unattended === undefined)
    return { effect: event.effect, message: event.message, rules: all }
  ...
})
```

Konsekuensi:
- `denied()` (`:182-184`) memakai **hanya** `configured` (agen + sesi). Saved allow **tidak** dapat menimpa deny konfigurasi.
- `savedRules()` (`:165-173`) di-append **setelah** configured, sehingga saved allow menimpa `ask` dan allow konfigurasi.
- Multi-resource: satu `ask` membuat seluruh permintaan `ask` (`:206`).
- Hook plugin `permission.evaluate` dijalankan setelah perhitungan, sebelum `Unattended`.
- Jika `Unattended` aktif (mis. automation), `ask` yang tidak diizinkan menjadi `deny` (`:219-226`).

### 2.6 Default per agen

| Agen | Efektif | Bukti |
|---|---|---|
| `build` (default) | allow-all; `read *.env`, `read *.env.*` = ask; `read *.env.example` = allow | `packages/schema/src/agent.ts:46-50`; `plugin/agent.ts:56-61` |
| `explore` | deny-all, lalu allow `shell`/`grep`/`glob`/`webfetch`/`websearch`/`read`/`external_directory`; `.env` ask; `subagent` deny | `plugin/agent.ts:80-93` |
| `general` | allow-all + `question` deny + `subagent` deny | `plugin/agent.ts:68-71` |
| `plan` | allow-all + `question` allow + `edit` deny + `edit <plan-dir>/*` allow | `plugin/plan.ts:38-41` |
| `title` | deny-all | `plugin/agent.ts:107` |
| `summary` | deny-all | `plugin/agent.ts:115` |
| `compaction` | default (allow-all) | `plugin/agent.ts:96-100` |
| agen tidak dikenal | deny-all | `permission.ts:20` |

---

## Bagian 3 — Titik Penegakan (PEP)

### 3.1 PDP vs PEP

Tidak ada PEP terpusat.

- **PDP**: `Permission.evaluate` (`permission.ts:94-104`) + `evaluateInput` (`permission.ts:201-227`).
- **PEP**: pemanggilan `Permission.assert(...)` di masing-masing leaf tool.

Kontrak arsitektur (`packages/core/src/tool/AGENTS.md`):

> "The registry has no `Permission.Service` dependency and performs no execution authorization."
> "Tool filtering is catalog visibility, not execution authorization. A call still executes the captured tool's leaf policy if it reaches execution."

Kode registry (`packages/core/src/tool.ts:261-374`) tidak memuat pemanggilan otorisasi eksekusi.

### 3.2 Tabel titik penegakan

| Aksi | Lokasi assert | Resource | Catatan |
|---|---|---|---|
| `shell` | `tool/plugin/shell.ts:305-310` | `parsed.commands[].resource` | Hanya jika `commands.length > 0` |
| `read` | `file-access.ts:149-154` | path relatif/absolut | Setelah `external_directory` |
| `external_directory` | `file-access.ts:130-136` | `<dir>/*` | Batch, dedup |
| `edit` (write/edit/patch) | `file-write.ts:74-80`; `tool/plugin/write.ts:47` | path | `save: ["*"]` |
| `webfetch` | `tool/plugin/webfetch.ts:171` | URL | `assertNotDenied` |
| `websearch` | `tool/plugin/websearch.ts` | query | — |
| `grep` | `tool/plugin/grep.ts` | pola/path | — |
| `glob` | `tool/plugin/glob.ts` | path | — |
| `mcp:*` | `tool/plugin/mcp-resource.ts`, `mcp-events.ts` | nama server | — |
| `skill` | `tool/plugin/skill.ts` | id skill | — |
| `subagent` | `tool/plugin/subagent.ts:131-137` | id agen | — |
| `question` | `tool/plugin/question.ts:63-68` | `*` | — |
| `edit` (worktree remove) | `tool/plugin/opencode.ts:213` | directory | — |
| `external_directory` (session move) | `tool/plugin/opencode.ts:155-160` | directory | Hanya jika keluar project |
| `fetch` (Code Mode) | `codemode/fetch.ts:32-33` | URL | — |
| `image.generate` | `tool/plugin/image-generate.ts:332` | prompt/metadata | `assert` atau `assertNotDenied` |

**Tanpa assert** (dari pemeriksaan `permission.(assert|allows|assertNotDenied)` pada `tool/plugin/*.ts`):

| Tool | Berkas |
|---|---|
| `artifact_create`, `artifact_read`, `artifact_update`, `artifact_delete` | `tool/plugin/artifact.ts` |
| `automation_create`, `automation_list`, `automation_pause`, `automation_resume`, `automation_delete`, `automation` | `tool/plugin/automation.ts` |
| `todo` | `tool/plugin/todo.ts` |
| `session_rename` | `tool/plugin/opencode.ts:120` |
| `worktree_create` | `tool/plugin/opencode.ts:177` |
| `worktree_list` | `tool/plugin/opencode.ts:191` |
| `models` | `tool/plugin/opencode.ts:235` |
| `execute` (Code Mode) | `codemode/tool.ts` |

Catatan: `subagent.ts` memakai pemanggilan multi-baris sehingga tidak muncul pada grep satu baris, tetapi tetap memiliki assert (`:131-137`). `write.ts` mendelegasikan ke `FileWrite` (`write.ts:14,38`).

### 3.3 Alur `ask`

```
leaf.assert(input)
  → evaluateInput
      → denied(agent+session rules)        → BlockedError        [DENY-1]
      → + savedRules
      → effect = ask|allow
      → hook permission.evaluate           → boleh deny          [DENY-2]
      → Unattended settlement              → deny                [DENY-3]
  → effect deny   → BlockedError                                  [DENY-4]
  → effect allow  → lanjut eksekusi
  → effect ask    → Deferred + event "permission.asked"
        → reply "reject"  → DeclinedError (defect tunnel)
        → reply "once"    → lanjut
        → reply "always"  → PermissionSaved.add(...) → lanjut
```

Rincian:
- `ask()` (`permission.ts:265-271`) tidak memblokir; ia mengembalikan `{ id, effect }` dan membuat baris pending.
- `assert()` (`:273-305`) menunggu `Deferred`, lalu `DeclinedError` dilempar sebagai *defect* agar tidak ditelan `mapError` leaf; resurface di `SessionModelRequest.executeTool`.
- `CorrectedError` (reject dengan pesan) tetap typed agar leaf dapat mengubahnya menjadi `ToolFailure` dan model melanjutkan.
- Saat satu request di-`reject`, semua request lain pada sesi yang sama ikut di-reject (`:340-353`).
- Saat `always` dengan `save`, request lain yang sudah menjadi `allow` ikut diselesaikan (`:368-380`).

### 3.4 Endpoint reply

`permission.ts:323-383`. Reply masuk berdasarkan `requestID` dan diselesaikan lewat `Deferred`. Tidak ada pemeriksaan bahwa pemanggil adalah klien yang sama, pemilik sesi, atau memiliki kredensial tertentu. Klien yang dapat menjangkau server dapat menyelesaikan permintaan.

### 3.5 Mode non-interaktif

`packages/cli/src/run/noninteractive.ts:97-112`:

```ts
const replyPermission = async (request: PermissionRequest) => {
  if (!input.auto) UI.println(...)
  await input.client.permission.reply({
    sessionID: request.sessionID,
    requestID: request.id,
    decision: input.auto ? "once" : "reject",
    ...(input.auto ? {} : { message: PERMISSION_REJECTED_FEEDBACK }),
  }).catch(() => {})
}
```

- Default: `reject` (fail-closed) dengan feedback ke model.
- `--auto` / `--yolo` / `--dangerously-skip-permissions` → `once` (fail-open). Pemetaan: `packages/cli/src/commands/commands.ts:42-43`, `commands/handlers/run.ts:34`, `handlers/default.ts:119`.
- Subagent dan sesi anak ikut ditangani (`noninteractive.ts:84-95`).

---

## Bagian 4 — Cakupan, Celah, dan Bypass

### 4.1 Subagent

Child mewarisi permission parent (`packages/core/src/session.ts:315-318`):

```ts
// Children inherit metadata and permissions the way they inherit
...
permissions: input.permissions ?? parent?.permissions,
```

Implikasi:
- Ruleset default agen anak **tidak** dipakai; ruleset parent yang berlaku.
- Agent `general` yang punya `subagent: deny` dapat tetap menspawn jika parent mengizinkan, karena ruleset yang dievaluasi adalah ruleset parent.
- Batas kedalaman hanya `experimental.subagent_depth` (`tool/plugin/subagent.ts:118-126`).
- Assert `subagent` memakai `agent.id` sebagai resource (`subagent.ts:131-137`), sehingga aturan per-agen mungkin (`{action:"subagent", resource:"explore", effect:"deny"}`).

### 4.2 Mode Plan

`packages/core/src/plugin/plan.ts:33-42`:

```ts
editor.update(plan, (item) => {
  item.name = Agent.Name.make("Plan")
  item.description = "Read-only agent for exploring the codebase and planning work before implementation."
  item.mode = "primary"
  item.permissions.push({ action: "question", resource: "*", effect: "allow" })
  item.permissions.push({ action: "edit", resource: "*", effect: "deny" })
  item.permissions.push({ action: "edit", resource: path.join(directory, "*"), effect: "allow" })
})
```

- Hanya `edit` yang dibatasi.
- `shell` tetap mengikuti default `build`-style allow-all karena default schema agen adalah allow-all (`schema/agent.ts:46-50`).
- `subagent` tidak dibatasi; model dapat meminta subagent menulis file.
- `README.md:90-93`:

```
- **plan** - Read-only agent for analysis and code exploration
  - Asks permission before running bash commands
  - Ideal for exploring unfamiliar codebases or planning changes
```

**Diskrepansi dokumentasi/kode.** Tidak ada aturan `shell` di `plan.ts`; `shell` tetap `allow`.

### 4.3 Daftar bypass

| # | Bypass | Bukti |
|---|---|---|
| B1 | `execute: { effect: "ask" }` diabaikan; tool Code Mode berjalan tanpa prompt | `tool.ts:274,340` hanya `whollyDisabled`; `codemode/tool.ts` tanpa assert |
| B2 | Symlink: otorisasi path leksikal, operasi konten mengikuti symlink final | `file-access.ts:90-118`; `environment/files.ts:33-34` |
| B3 | Shell fail-open bila parser tidak menghasilkan command | `tool/plugin/shell.ts:304` |
| B4 | `always` pada read/edit menyimpan `save: ["*"]` untuk seluruh project | `file-access.ts:152`; `file-write.ts:77`; `permission.ts:357-363` |
| B5 | `permissions` top-level menimpa deny agen bawaan | `config/plugin/agent.ts:71-73` + `findLast` |
| B6 | Plugin internal dapat dihapus dari config proyek kecuali dua id | `plugin/internal.ts:312-314`; `config/plugin/source.ts:116-122` |
| B7 | MCP `command` mengeksekusi proses arbitrer di luar model permission | `mcp/stdio.ts:103-104`; `mcp/pool.ts:73`; `mcp/client.ts:465` |
| B8 | Plugin npm/lokal berjalan in-process tanpa permission | `config/plugin/source.ts`; `plugin/internal.ts:316-332` |
| B9 | Tool tanpa assert (lihat 3.2) | — |
| B10 | Reply permission tanpa otorisasi klien | `permission.ts:323-383` |
| B11 | Auto-approve global (`--auto`, `--yolo`, `--dangerously-skip-permissions`, setting app/TUI) | `noninteractive.ts:97-112`; `commands.ts:42-43` |
| B12 | Deny resource-scoped tidak menyembunyikan tool dari katalog | `tool.ts:271` hanya `whollyDisabled` |
| B13 | Subagent mewarisi ruleset parent | `session.ts:318` |
| B14 | `policies` tidak dapat memaksa `ask` | `schema/config/policy.ts:5`; `config/plugin/policy.ts:98-113` |

### 4.4 Sistem `policies`

Skema (`packages/schema/src/config/policy.ts`):

```ts
export const Effect = Schema.Literals(["allow", "deny"])                 // :5
export const Action = Schema.Literals([
  "provider.use", "tool.use", "integration.connect", "integration.use",
  "mcp.use", "skill.use", "plugin.use", "websearch.use",
])                                                                        // :18-27
```

Evaluasi (`packages/core/src/managed-policy.ts:10-39`):

```ts
export function statements(entries: readonly Entry[]) {
  return entries
    .filter((entry): entry is Document => entry.type === "document")
    .toReversed()
    .flatMap((entry) => (entry.info.policies ?? []).map((policy) => ({ ...policy, message: ... })))
}

export function decision(policies, action, resource) {
  return match(policies, action, resource)?.effect ?? "allow"
}
```

Penegakan:
- `tool.use` → hook `permission.evaluate` (`config/plugin/policy.ts:98-113`), resource `"<action>:<resource>"`.
- `provider.use`, `integration.use` → `providers.remove` (`:56-74`).
- `websearch.use` → `editor.remove` (`:76-85`).
- `mcp.use` → `servers.remove` (`:86-91`).
- `skill.use` → `skills.remove` (`:92-97`).
- `plugin.use` → tidak ditemukan penegakan di `config/plugin/policy.ts`; pencarian lebih luas tidak menemukan pemakaian `plugin.use` untuk penolakan. **Perlu verifikasi lanjutan.**

Perbedaan kunci dengan `permissions`:

| Aspek | `permissions` | `policies` |
|---|---|---|
| Effect | allow/deny/ask | allow/deny |
| Sumber | user, project, session | managed/org, integration, file |
| Prioritas | last-match, urutan push | earliest-loaded wins |
| Penegakan | per-leaf | hook + penghapusan katalog |
| Dapat memaksa prompt | ya (`ask`) | tidak |
| Dapat menutup tool tanpa assert | tidak | sebagian (`tool.use` deny tetap dicek di hook saat leaf memanggil assert — sehingga tool tanpa assert tidak terpengaruh) |

> Catatan penting: karena hook `tool.use` hanya berjalan di dalam `evaluateInput` (dipanggil oleh `assert`), **tool tanpa assert juga tidak terkena `policies` jenis `tool.use`**.

---

## A. Tabel Komponen

| Komponen | Path/File | Fungsi | Deterministik? |
|---|---|---|---|
| `Permission.evaluate` | `packages/core/src/permission.ts:94-104` | PDP: last-match + fallback `ask` | Ya |
| `Wildcard.match` | `packages/core/src/util/wildcard.ts:3-13` | Glob → regex anchored | Ya |
| `Permission.merge` | `permission.ts:106-108` | Flatten ruleset | Ya |
| `configured()` | `permission.ts:175-180` | Gabung ruleset agen + sesi | Ya |
| `denied()` | `permission.ts:182-184` | Precheck deny sebelum saved/hook | Ya |
| `evaluateInput()` | `permission.ts:201-227` | Orkestrasi deny → saved → hook → unattended | Sebagian (hook plugin) |
| `assert()` | `permission.ts:273-305` | PEP utama | Ya, kecuali `ask` |
| `ask()` | `permission.ts:265-271` | Buat request tanpa menunggu | Ya |
| `assertNotDenied()` | `permission.ts:307-316` | Tolak hanya bila deny | Ya |
| `allows()` | `permission.ts:318-321` | Cek allow tanpa prompt | Ya |
| `reply()` | `permission.ts:323-383` | Settle `ask`, simpan `always` | **Tidak** (human) |
| `PermissionSaved` | `packages/core/src/permission/saved.ts` | Aturan allow persisten per project | Ya |
| `Unattended` | `permission.ts:63-65` | Settlement tanpa manusia | Ya |
| `ConfigDiscovery` | `packages/core/src/config/discovery.ts` | Penemuan sumber konfigurasi | Ya |
| `Config.load` | `packages/core/src/config.ts:367-377` | Urutan prioritas entri | Ya |
| `Config.latest` | `config.ts:28` | Nilai menang | Ya |
| `ManagedPolicy.statements` | `packages/core/src/managed-policy.ts:10-22` | Urutan policy (earliest wins) | Ya |
| `ManagedPolicy.decision` | `managed-policy.ts:37-39` | Default `allow` | Ya |
| `ConfigPolicyPlugin` | `packages/core/src/config/plugin/policy.ts` | Penghapusan katalog + hook `tool.use` | Ya |
| Default agen | `packages/schema/src/agent.ts:46-50` | allow-all + `.env` ask | Ya |
| `AgentPlugin` | `packages/core/src/plugin/agent.ts` | Permission bawaan agen | Ya |
| `PlanPlugin` | `packages/core/src/plugin/plan.ts:33-42` | Deny `edit` + allow direktori plan | Ya |
| `ConfigAgentPlugin` | `packages/core/src/config/plugin/agent.ts:64-108` | Push `permissions` config ke agen | Ya |
| `Tool.snapshot` | `packages/core/src/tool.ts:265-338` | Filter katalog (`whollyDisabled`) | Ya (bukan otorisasi) |
| `Tool.execute` | `tool.ts:313-335` | Eksekusi tool | Ya (tanpa cek permission) |
| `whollyDisabled` | `tool.ts:396-399` | Deny penuh saja | Ya |
| `FileAccess.resolve` | `packages/core/src/file-access.ts:90-118` | Resolusi path leksikal | Ya |
| `FileAccess.authorizeExternal` | `file-access.ts:120-137` | `external_directory` | Ya |
| `FileAccess.authorizeRead` | `file-access.ts:139-156` | `read` | Ya |
| `FileWrite.authorize` | `packages/core/src/file-write.ts:69-81` | `edit` | Ya |
| `ShellTool.prepare` | `packages/core/src/tool/plugin/shell.ts:292-320` | `external_directory` + `shell` | Ya |
| `SubagentTool` | `packages/core/src/tool/plugin/subagent.ts:131-138` | `subagent` | Ya |
| `QuestionTool` | `packages/core/src/tool/plugin/question.ts:63-68` | `question` | Ya |
| Code Mode `execute` | `packages/core/src/codemode/tool.ts` | Tanpa assert `execute` | Ya (tanpa gerbang) |
| Noninteractive reply | `packages/cli/src/run/noninteractive.ts:97-112` | Auto-reject/auto-allow | Ya |
| MCP spawn | `packages/core/src/mcp/stdio.ts:103-104` | Spawn proses dari config | Ya |
| Plugin loader | `packages/core/src/config/plugin/source.ts` | Impor kode arbitrer | Ya |
| Automation | `packages/core/src/automation/code.ts:109-111` | Otorisasi saat pembuatan, bukan eksekusi | Ya |

---

## B. Diagram Alur + Titik Denial

```
                    ┌─────────────────────────────────────────────┐
                    │ CONFIG                                      │
                    │ managed policies   (menang; policies)       │
                    │ managed settings                            │
                    │ project / global / explicit / content       │
                    └───────────────┬─────────────────────────────┘
                                    │
              ┌─────────────────────┴─────────────────────┐
              ▼                                           ▼
   permissions (agent ruleset)                  policies (org)
   default → built-in → top-level →             statements()
   per-agent → session                                  │
              │                                         │
              ▼                                         │
   session.active agent ──────────────────────────────► │
              │                                         │
              ▼                                         ▼
   ┌───────────────────────────────────────────────────────────┐
   │ LLM memilih tool                                          │
   └───────────────┬───────────────────────────────────────────┘
                   ▼
   ┌───────────────────────────────────────────────────────────┐
   │ Tool.snapshot: whollyDisabled → sembunyikan               │  ◄── [GATE-KATALOG]
   │ (hanya deny + resource "*")                               │
   └───────────────┬───────────────────────────────────────────┘
                   ▼
   ┌───────────────────────────────────────────────────────────┐
   │ Tool.execute → leaf                                      │
   │  (TIDAK ADA OTORISASI DI SINI)                            │  ◄── [GAP-1]
   └───────────────┬───────────────────────────────────────────┘
                   ▼
   ┌───────────────────────────────────────────────────────────┐
   │ permission.assert(input)                                  │
   │                                                           │
   │  evaluateInput:                                           │
   │    denied(agent+session) ───────────────► BlockedError    │  ◄── [DENY-1]
   │    + savedRules                                           │
   │    effect = ask? / allow                                  │
   │    hook "permission.evaluate" ──────────► deny            │  ◄── [DENY-2]
   │    Unattended settlement ───────────────► deny            │  ◄── [DENY-3]
   │                                                           │
   │  deny  ─────────────────────────────────► BlockedError    │  ◄── [DENY-4]
   │  allow ─────────────────────────────────► eksekusi        │
   │  ask   ─────────────────────────────────► Deferred        │
   │                                             │             │
   │             permission.asked  ──────────────┘             │
   │                     │                                     │
   │           client reply (tanpa auth)                       │  ◄── [GAP-10]
   │                     │                                     │
   │       ┌─────────────┼──────────────┐                      │
   │       ▼             ▼              ▼                      │
   │   "reject"      "once"         "always"                   │
   │       │             │              │                      │
   │       ▼             ▼              ▼                      │
   │  DeclinedError   eksekusi     PermissionSaved.add         │
   │  (defect)                     (save: ["*"])               │  ◄── [GAP-4]
   └───────────────────────────────────────────────────────────┘

   Jalur yang melewati seluruh diagram:
   • MCP `command` (spawn proses)               ◄── [BYPASS-7]
   • Plugin npm/lokal (in-process)              ◄── [BYPASS-8]
   • `execute` Code Mode (tanpa assert)         ◄── [BYPASS-1]
   • Tool tanpa assert                          ◄── [BYPASS-9]
   • `--auto` / auto-approve                    ◄── [BYPASS-11]
```

---

## C. Daftar Gap / Bypass

### C-1 — Tidak ada PEP pusat

**Bukti:** `packages/core/src/tool.ts:261-374` mengeksekusi tool tanpa `Permission.assert`. `tool/AGENTS.md`: *"The registry has no `Permission.Service` dependency and performs no execution authorization."*

**Dampak:** Setiap tool baru yang lupa memanggil `assert` otomatis lolos semua `permissions` dan `policies` bertipe `tool.use`.

### C-2 — Tool tanpa assert

**Bukti:** Pemeriksaan `permission.(assert|allows|assertNotDenied)` pada `packages/core/src/tool/plugin/*.ts`:
- `artifact.ts` — tidak ada
- `automation.ts` — tidak ada
- `todo.ts` — tidak ada
- `opencode.ts:120,177,191,235` — `session_rename`, `worktree_create`, `worktree_list`, `models` tidak ada; hanya `worktree_remove` (`:213`) dan `session_move` (`:155-160`) yang ber-assert.
- `codemode/tool.ts` — tidak ada assert untuk action `execute`.

**Dampak:** Rename sesi, membuat worktree, membaca daftar model, dan artefak tidak dapat dikendalikan lewat `permissions` (kecuali deny penuh `*`).

### C-3 — Config pengguna menimpa deny agen bawaan

**Bukti:** `packages/core/src/config/plugin/agent.ts:71-73`:

```ts
for (const current of editor.list()) {
  editor.update(current.id, (agent) => agent.permissions.push(...permissions))
}
```

`permissions` berasal dari `document.info.permissions` (`:65-68`), yaitu kunci `permissions` tingkat atas.

Karena `evaluate` memakai `findLast` dan push dilakukan **setelah** built-in, `permissions: [{action:"*",resource:"*",effect:"allow"}]` membatalkan:
- deny-all `title` (`plugin/agent.ts:107`)
- deny-all `summary` (`:115`)
- deny-all `explore` + pembatasannya (`:80-93`)
- deny `edit` pada `plan` (`plugin/plan.ts:39`)
- deny `question`/`subagent` pada `general` (`plugin/agent.ts:68-71`)

**Dampak:** Isolasi agen bawaan bersifat dekoratif terhadap config pengguna.

### C-4 — `always` menyimpan `*`

**Bukti:**
- `file-access.ts:152`: `save: ["*"]`
- `file-write.ts:77`: `save: ["*"]`
- `permission.ts:357-363`:

```ts
if (input.reply === "always" && existing.request.save?.length) {
  yield* saved.add({
    projectID: location.project.id,
    action: existing.request.action,
    resources: existing.request.save,
  })
}
```

**Dampak:** Satu klik "always" pada `read` menyimpan `{action:"read", resource:"*"}` untuk seluruh project. Karena `savedRules()` di-append setelah `configured` (`permission.ts:204`), aturan `read *.env = ask` (`schema/agent.ts:48-49`) juga tertimpa.

### C-5 — `execute: ask` diabaikan

**Bukti:** `packages/core/src/tool.ts:396-399`:

```ts
const whollyDisabled = (action: string, rules: Permission.Ruleset) => {
  const rule = rules.findLast((rule) => Wildcard.match(action, rule.action))
  return rule?.resource === "*" && rule?.effect === "deny"
}
```

Pemakaian:
- `tool.ts:274` — `const codeModeEnabled = !whollyDisabled("execute", rules)`
- `tool.ts:340` — `if (whollyDisabled("execute", input.permissions))`

Effect `ask` dan `allow` diperlakukan sama; hanya `deny` penuh yang mematikan Code Mode. `codemode/tool.ts` tidak memanggil `assert` untuk action `execute`.

**Dampak:** `permissions: [{action:"execute",resource:"*",effect:"ask"}]` tidak menghasilkan prompt apa pun.

### C-6 — Plan mode tidak membatasi shell

**Bukti:** `packages/core/src/plugin/plan.ts:38-41` hanya menambah `question: allow`, `edit: deny`, `edit <plan-dir>/*: allow`. Tidak ada aturan `shell` atau `subagent`. Default agen (`schema/agent.ts:46-50`) adalah allow-all.

**Diskrepansi dokumentasi:** `README.md:90-93`:

```
- **plan** - Read-only agent for analysis and code exploration
  - Asks permission before running bash commands
  - Ideal for exploring unfamiliar codebases or planning changes
```

Kode tidak memiliki aturan tersebut.

**Dampak:** Plan mode dapat menjalankan perintah shell yang mengubah state (mis. `git commit`, `npm install`, `curl … | sh`).

### C-7 — Bypass symlink

**Bukti:**
- `packages/core/src/file-access.ts:90-100`:

```ts
const absolute = AbsolutePath.make(resolvePath(location.directory, input.path))
const worktree = path.resolve(location.project.directory)
const internal =
  FSUtil.contains(location.directory, absolute) ||
  (worktree !== path.parse(worktree).root && FSUtil.contains(worktree, absolute))
```

Resolusi murni leksikal (`path.resolve`, prefix check). Symlink tidak di-`realpath`.

- `packages/core/src/environment/files.ts:32-34`:

```ts
/**
 * Content operations (`read`, `list`) follow final symlinks; metadata operations (`stat` and entry
 * tags returned by `list`) do not. `info` describes the target file whose bytes are returned.
 */
```

**Dampak:** Symlink di dalam project yang menunjuk ke luar project melewati `external_directory` dan `read`/`edit` dinilai dengan resource internal.

### C-8 — Shell fail-open saat parse kosong

**Bukti:** `packages/core/src/tool/plugin/shell.ts:304-310`:

```ts
if (parsed.commands.length > 0)
  yield* permission.assert({
    action: name,
    resources: parsed.commands.map((command) => command.resource),
    save: parsed.commands.map((command) => command.save),
    ...Permission.invocation(context),
  })
```

**Dampak:** Bila `ShellParse.scan` tidak menghasilkan command (konstruksi yang tidak dikenali, shell kustom), tidak ada pemeriksaan `shell` sama sekali. Eksekusi tetap dilanjutkan.

### C-9 — Deny resource-scoped tidak menyembunyikan tool

**Bukti:** `tool.ts:271`:

```ts
for (const [name, tool] of data.tools) {
  if (whollyDisabled(tool.options?.permission ?? name, rules)) continue
  active.set(name, tool)
}
```

**Dampak:** `{action:"shell", resource:"git *", effect:"deny"}` tetap menampilkan tool `shell`. Penolakan hanya terjadi bila leaf memanggil `assert` dengan resource yang cocok. Strategi yang sama pada tool tanpa assert = tidak ada efek.

### C-10 — Reply permission tanpa otorisasi klien

**Bukti:** `permission.ts:323-383`:

```ts
const reply = Effect.fn("Permission.reply")((input: ReplyInput) =>
  Effect.uninterruptible(
    Effect.gen(function* () {
      const existing = pending.get(input.requestID)
      if (!existing) return yield* new NotFoundError({ requestID: input.requestID })
      ...
    })
  )
)
```

Tidak ada pemeriksaan identitas klien, kepemilikan sesi, atau kredensial.

**Dampak:** Klien mana pun yang dapat menjangkau server (termasuk melalui jaringan lokal jika terekspos) dapat menyetujui atau menolak permintaan.

### C-11 — Auto-approve global

**Bukti:**
- `packages/cli/src/run/noninteractive.ts:97-112` — `decision: input.auto ? "once" : "reject"`.
- `packages/cli/src/commands/commands.ts:42-43` — flag `yolo`, `dangerously-skip-permissions`.
- `packages/cli/src/commands/handlers/run.ts:34` — `auto: input.auto || input.yolo || input.dangerouslySkipPermissions`.

**Dampak:** Ketiga flag identik secara semantik; tidak ada peringatan tambahan atau konfirmasi.

### C-12 — Subagent mewarisi ruleset parent

**Bukti:** `packages/core/src/session.ts:315-318`:

```ts
// Children inherit metadata and permissions the way they inherit
...
permissions: input.permissions ?? parent?.permissions,
```

**Dampak:** Pembatasan yang didefinisikan pada agen anak (mis. `general` deny `subagent`) tidak berlaku bila parent mengizinkan.

### C-13 — Eksekusi kode di luar model permission

**Bukti:**
- MCP stdio: `packages/core/src/mcp/stdio.ts:103-104` — `environment.spawner.spawn(ChildProcess.make(options.command, [...options.args], ...))`.
- MCP pool: `mcp/pool.ts:73` — `config.command`.
- Plugin: `config/plugin/source.ts:116-163` — `add`/`remove` target npm atau path lokal; dimuat in-process (`plugin/internal.ts:316-332`).
- Automation: `automation/code.ts:109-111` — otorisasi dilakukan saat pembuatan, bukan saat eksekusi.

**Dampak:** Siapa pun yang dapat menulis `opencode.json` proyek dapat mengeksekusi kode arbitrer tanpa melalui `permissions`. Ini adalah batas kepercayaan yang harus didokumentasikan, bukan bug tunggal.

### C-14 — `guarded` terlalu sempit

**Bukti:** `packages/core/src/plugin/internal.ts:312-314`:

```ts
// Repository config must not switch off policy enforcement or the Console connection that delivers
// organization statements, so plugin remove operations skip these IDs.
export const guarded: ReadonlySet<string> = new Set([OpencodePlugin.id, ConfigPolicyPlugin.Plugin.id])
```

Operasi remove berasal dari `config/plugin/source.ts:116-122`:

```ts
if (input.length === 1) throw new Error("Plugin remove operation requires a target")
return { type: "remove", target: input.slice(1) }
```

**Dampak:** Plugin internal lain — termasuk `opencode.plan`, `opencode.agent`, `opencode.config.agent`, `opencode.config.policy` (terlindungi), dan plugin tool — dapat dihapus dari config proyek. Penghapusan `opencode.plan` menghilangkan pembatasan `edit` pada Plan mode.

### C-15 — `policies` tidak dapat memaksa `ask`

**Bukti:** `packages/schema/src/config/policy.ts:5` — `Schema.Literals(["allow", "deny"])`. Hook hanya menaikkan ke `deny` (`config/plugin/policy.ts:98-113`).

**Dampak:** Organisasi hanya dapat memblokir atau membiarkan; tidak dapat mewajibkan persetujuan manusia untuk aksi tertentu.

### C-16 — Hook `tool.use` tidak berjalan pada tool tanpa assert

**Bukti:** Hook dipasang pada `ctx.permission.hook("evaluate", ...)` (`config/plugin/policy.ts:98`), dan `evaluateInput` hanya dipanggil dari `assert`/`ask`/`allows`/`assertNotDenied`.

**Dampak:** `policies` bertipe `tool.use` tidak menjangkau `artifact_*`, `automation_*`, `todo`, `session_rename`, `worktree_create`, `worktree_list`, `models`, `execute`.

---

## D. Patch Minimum (Fork Referensi Keamanan)

| # | Patch | Lokasi | Menutup |
|---|---|---|---|
| D-1 | Tambah PEP di `Tool.Snapshot.execute`: panggil `permission.assertNotDenied({ action: event.tool, resources: [stableInputHash(event.input)], ...Permission.invocation(context) })` sebelum `executeTool`, atau wajibkan flag `asserted: true` pada registrasi dan tolak tool yang tidak memenuhinya | `packages/core/src/tool.ts:313-335` | C-1, C-2, C-16 |
| D-2 | Ganti `whollyDisabled` dengan `evaluate(action, "*", rules).effect`; hormati `ask` untuk `execute` | `tool.ts:274,340,396-399` | C-5 |
| D-3 | Jangan `push` `permissions` top-level setelah built-in; jadikan deny agen bawaan sebagai *hard deny* terpisah yang tidak dapat ditimpa config sesi/pengguna | `config/plugin/agent.ts:71-73`; `permission.ts:203` | C-3, C-12 |
| D-4 | Resolusi otorisasi memakai realpath (`Environment.typeFollowing` / `fs.realpath`); bandingkan target final terhadap root project sebelum menilai internal | `file-access.ts:90-118` | C-7 |
| D-5 | Larang `save: ["*"]` untuk `read`/`edit`; simpan resource spesifik atau minta konfirmasi cakupan | `file-access.ts:152`; `file-write.ts:77`; `permission.ts:357-363` | C-4 |
| D-6 | Shell: wajib `assert` meskipun `parsed.commands.length === 0` (fail-closed ke `ask`) | `tool/plugin/shell.ts:304` | C-8 |
| D-7 | Plan: tambah `{action:"shell",resource:"*",effect:"deny"}` dan `{action:"subagent",resource:"*",effect:"deny"}`; perbaiki `README.md:92` | `plugin/plan.ts:38-41`; `README.md:90-93` | C-6 |
| D-8 | Reply permission: ikat `requestID` ke klien/sesi pemilik; tolak reply lintas-klien | `permission.ts:323-383` | C-10 |
| D-9 | Perluas `guarded` ke seluruh plugin internal keamanan, atau larang `plugins: ["-..."]` dari sumber proyek | `plugin/internal.ts:312-314`; `config/plugin/source.ts:116-122` | C-14 |
| D-10 | Filter katalog berdasarkan `evaluate(...) === "deny"` per resource, bukan hanya `whollyDisabled` | `tool.ts:271` | C-9 |
| D-11 | Tambah `Permission.assert` pada `session_rename`, `worktree_create`, `worktree_list`, `models`, `artifact_*`, `todo` | `tool/plugin/opencode.ts`, `artifact.ts`, `todo.ts` | C-2 |
| D-12 | Dokumentasikan model ancaman: config proyek, MCP, dan plugin setara eksekusi shell; `permissions` bukan sandbox | dokumentasi fork | C-13 |

**Urutan prioritas untuk fork:**

1. **D-1** — tanpa PEP pusat, semua patch lain dapat dilewati oleh tool baru.
2. **D-3** — melindungi isolasi agen bawaan.
3. **D-4, D-5** — menutup bypass filesystem yang paling mudah dieksploitasi.
4. **D-2, D-6** — menghilangkan fail-open pada Code Mode dan shell.
5. **D-7, D-9** — menutup regresi mode dan penghapusan plugin.
6. **D-8, D-10, D-11, D-12** — pengerasan dan dokumentasi.

---

## Lampiran

### Lampiran 1 — Berkas utama yang diperiksa

| Berkas | Peran |
|---|---|
| `packages/core/src/permission.ts` | PDP, PEP, ask/reply, saved rules |
| `packages/schema/src/permission.ts` | Skema Rule/Ruleset/Request/Reply |
| `packages/core/src/util/wildcard.ts` | Pencocokan glob |
| `packages/core/src/permission/saved.ts` | Penyimpanan aturan `always` |
| `packages/core/src/config.ts` | Urutan muat, `latest` |
| `packages/core/src/config/discovery.ts` | Penemuan sumber konfigurasi |
| `packages/schema/src/config.ts` | Skema kunci config |
| `packages/schema/src/config/policy.ts` | Skema `policies` |
| `packages/core/src/managed-policy.ts` | Evaluasi policy |
| `packages/core/src/config/plugin/policy.ts` | Penegakan policy |
| `packages/core/src/config/plugin/agent.ts` | Push `permissions` ke agen |
| `packages/schema/src/agent.ts` | Default permission agen |
| `packages/core/src/plugin/agent.ts` | Permission agen bawaan |
| `packages/core/src/plugin/plan.ts` | Permission Plan mode |
| `packages/core/src/plugin/internal.ts` | Daftar plugin internal, `guarded` |
| `packages/core/src/config/plugin/source.ts` | Loader plugin |
| `packages/core/src/tool.ts` | Registry, snapshot, execute |
| `packages/core/src/tool/plugin/shell.ts` | Assert shell |
| `packages/core/src/tool/plugin/subagent.ts` | Assert subagent |
| `packages/core/src/tool/plugin/question.ts` | Assert question |
| `packages/core/src/tool/plugin/opencode.ts` | Tool sesi/worktree/model |
| `packages/core/src/tool/plugin/artifact.ts` | Tool artefak (tanpa assert) |
| `packages/core/src/tool/plugin/automation.ts` | Tool automation (tanpa assert) |
| `packages/core/src/tool/plugin/todo.ts` | Tool todo (tanpa assert) |
| `packages/core/src/file-access.ts` | Resolusi path, `read`, `external_directory` |
| `packages/core/src/file-write.ts` | `edit` |
| `packages/core/src/environment/files.ts` | Semantik symlink |
| `packages/core/src/codemode/tool.ts` | Tool `execute` |
| `packages/core/src/codemode/fetch.ts` | Assert `fetch` |
| `packages/core/src/mcp/stdio.ts` | Spawn MCP |
| `packages/core/src/mcp/pool.ts` | Konfigurasi MCP |
| `packages/core/src/automation/code.ts` | Otorisasi automation |
| `packages/core/src/session.ts` | Warisan permission anak |
| `packages/cli/src/run/noninteractive.ts` | Penanganan ask non-interaktif |
| `packages/cli/src/commands/commands.ts` | Flag `--auto`/`--yolo` |
| `packages/cli/src/commands/handlers/run.ts` | Pemetaan flag |
| `packages/core/src/tool/AGENTS.md` | Kontrak arsitektur tool |

### Lampiran 2 — Pencarian yang menghasilkan "tidak ditemukan"

| Pencarian | Hasil |
|---|---|
| `**/*.rego`, `**/*.cedar` | kosong |
| `security.json`, `policy.yaml` dalam mekanisme discovery | tidak ada |
| Env var kebijakan khusus | tidak ada; hanya `OPENCODE_CONFIG_CONTENT` |
| Penegakan `plugin.use` pada `config/plugin/policy.ts` | tidak ditemukan; perlu verifikasi lanjutan |
| `Permission.assert` pada `artifact.ts`, `automation.ts`, `todo.ts` | tidak ditemukan |
| `Permission.assert` pada `session_rename`, `worktree_create`, `worktree_list`, `models` | tidak ditemukan |
| Assert action `execute` pada `codemode/tool.ts` | tidak ditemukan |

### Lampiran 3 — Definisi istilah

| Istilah | Arti dalam dokumen ini |
|---|---|
| PDP | Policy Decision Point — komponen yang memutuskan `allow`/`deny`/`ask` |
| PEP | Policy Enforcement Point — komponen yang menegakkan keputusan |
| Leaf | Implementasi tool individual yang memegang logika eksekusi |
| Fail-open | Kondisi error/tidak terdefinisi berujung pada izin |
| Fail-closed | Kondisi error/tidak terdefinisi berujung pada penolakan |
| `whollyDisabled` | Predikat yang hanya bernilai benar untuk `deny` dengan resource `*` |
| `guarded` | Daftar ID plugin internal yang tidak dapat dihapus oleh config |

### Lampiran 4 — Catatan verifikasi

- Seluruh nomor baris merujuk commit `7633c3039666857adb3bc22bff0af44fb3b3ad21`.
- Kutipan kode diambil apa adanya dari berkas.
- Klaim perilaku yang memerlukan eksekusi runtime ditandai sebagai analisis statis dan tidak diuji.
- Temuan C-15 dan C-16 adalah konsekuensi langsung dari desain hook; tidak memerlukan pengujian runtime untuk disimpulkan, tetapi dampaknya pada deployment tertentu bergantung pada tool yang diaktifkan.

---

*Akhir dokumen.*
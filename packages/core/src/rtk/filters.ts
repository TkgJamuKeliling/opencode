// RTK output filters, ported from rtk-ai/rtk (through 9router's open-sse/rtk). Each takes a captured
// command's text and returns a smaller one that keeps what the model needs.

import {
  FIND_PER_DIR_MAX,
  FIND_TOTAL_DIR_MAX,
  GREP_PER_FILE_MAX,
  GIT_DIFF_HUNK_MAX_LINES,
  GIT_LOG_MAX_LINES,
  LS_EXT_SUMMARY_TOP,
  LS_NOISE_DIRS,
  READ_NUMBERED_MIN_HIT_RATIO,
  SEARCH_LIST_PER_DIR_MAX,
  SEARCH_LIST_TOTAL_DIR_MAX,
  SMART_TRUNCATE_HEAD,
  SMART_TRUNCATE_MIN_LINES,
  SMART_TRUNCATE_TAIL,
} from "./constants.js"

export type Filter = ((text: string) => string) & { readonly filterName: string }
const filter = (filterName: string, run: (text: string) => string): Filter => Object.assign(run, { filterName })

/** Keep HEAD + TAIL lines, replace the middle with a count. */
export const smartTruncate = filter("smart-truncate", (input) => {
  const lines = input.split("\n")
  if (lines.length < SMART_TRUNCATE_MIN_LINES) return input
  const head = lines.slice(0, SMART_TRUNCATE_HEAD)
  const tail = lines.slice(lines.length - SMART_TRUNCATE_TAIL)
  const cut = lines.length - head.length - tail.length
  return [...head, `... +${cut} lines truncated`, ...tail].join("\n")
})

/** Collapse consecutive duplicate lines and runs of blanks. */
export const dedupLog = filter("dedup-log", (input) => {
  const out: string[] = []
  let prev: string | null = null
  let runCount = 0
  let blankStreak = 0
  const flushRun = () => {
    if (prev !== null && runCount > 1) out.push(`  ... (${runCount - 1} duplicate lines)`)
  }
  for (const line of input.split("\n")) {
    if (line.trim() === "") {
      if (blankStreak < 1) out.push(line)
      blankStreak += 1
      flushRun()
      prev = null
      runCount = 0
      continue
    }
    blankStreak = 0
    if (line === prev) {
      runCount += 1
      continue
    }
    flushRun()
    out.push(line)
    prev = line
    runCount = 1
  }
  flushRun()
  return out.join("\n")
})

/** Drop the "N directories, M files" summary line and the surrounding blanks. */
export const tree = filter("tree", (input) => {
  const lines = input.split("\n")
  if (lines.length === 0) return input
  const filtered: string[] = []
  for (const line of lines) {
    if (line.includes("director") && line.includes("file")) continue
    if (line.trim() === "" && filtered.length === 0) continue
    filtered.push(line)
  }
  while (filtered.length > 0 && filtered[filtered.length - 1]!.trim() === "") filtered.pop()
  return filtered.join("\n")
})

// `ls -la` becomes "name/  (dirs)" and "name  size" plus a per-extension summary.
const LS_DATE_RE = /\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(\d{4}|\d{2}:\d{2})\s+/

const humanSize = (bytes: number) => {
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}M`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`
  return `${bytes}B`
}

const parseLsLine = (line: string) => {
  const m = LS_DATE_RE.exec(line)
  if (!m) return null
  const name = line.slice(m.index + m[0].length)
  const beforeParts = line.slice(0, m.index).split(/\s+/).filter(Boolean)
  if (beforeParts.length < 4) return null
  const fileType = beforeParts[0]!.charAt(0)
  let size = 0
  for (let i = beforeParts.length - 1; i >= 0; i--) {
    const n = Number(beforeParts[i])
    if (Number.isInteger(n) && String(n) === beforeParts[i]) {
      size = n
      break
    }
  }
  return { fileType, size, name }
}

export const ls = filter("ls", (input) => {
  const dirs: string[] = []
  const files: Array<[string, string]> = []
  const byExt = new Map<string, number>()
  for (const line of input.split("\n")) {
    if (line.startsWith("total ") || line.length === 0) continue
    const parsed = parseLsLine(line)
    if (!parsed) continue
    if (parsed.name === "." || parsed.name === "..") continue
    if (LS_NOISE_DIRS.includes(parsed.name)) {
      dirs.push(parsed.name)
      continue
    }
    if (parsed.fileType === "d") {
      dirs.push(parsed.name)
    } else if (parsed.fileType === "-" || parsed.fileType === "l") {
      const dot = parsed.name.lastIndexOf(".")
      const ext = dot > 0 ? parsed.name.slice(dot) : "no ext"
      byExt.set(ext, (byExt.get(ext) ?? 0) + 1)
      files.push([parsed.name, humanSize(parsed.size)])
    }
  }
  if (dirs.length === 0 && files.length === 0) return input
  let out = ""
  for (const d of dirs) out += `${d}/\n`
  for (const [name, size] of files) out += `${name}  ${size}\n`
  let summary = `\nSummary: ${files.length} files, ${dirs.length} dirs`
  if (byExt.size > 0) {
    const ext = Array.from(byExt.entries()).sort((a, b) => b[1] - a[1])
    const parts = ext.slice(0, LS_EXT_SUMMARY_TOP).map(([e, c]) => `${c} ${e}`)
    summary += ` (${parts.join(", ")}`
    if (ext.length > LS_EXT_SUMMARY_TOP) summary += `, +${ext.length - LS_EXT_SUMMARY_TOP} more`
    summary += ")"
  }
  return out + summary
})

/** "file:lineno:content" lines grouped per file. */
export const grep = filter("grep", (input) => {
  const byFile = new Map<string, Array<[string, string]>>()
  let total = 0
  for (const line of input.split("\n")) {
    const first = line.indexOf(":")
    if (first === -1) continue
    const second = line.indexOf(":", first + 1)
    if (second === -1) continue
    const file = line.slice(0, first)
    const lineNumStr = line.slice(first + 1, second)
    if (!/^\d+$/.test(lineNumStr)) continue
    total++
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file)!.push([lineNumStr, line.slice(second + 1)])
  }
  if (total === 0) return input
  const files = Array.from(byFile.keys()).sort()
  let out = `${total} matches in ${files.length}F:\n\n`
  for (const file of files) {
    const matches = byFile.get(file)!
    out += `[file] ${file} (${matches.length}):\n`
    for (const [lineNum, content] of matches.slice(0, GREP_PER_FILE_MAX)) out += `  ${lineNum.padStart(4)}: ${content.trim()}\n`
    if (matches.length > GREP_PER_FILE_MAX) out += `  +${matches.length - GREP_PER_FILE_MAX}\n`
    out += "\n"
  }
  return out
})

/** A list of paths grouped by their parent directory. */
export const find = filter("find", (input) => {
  const lines = input.split("\n").filter((l) => l.trim())
  if (lines.length === 0) return input
  const byDir = new Map<string, string[]>()
  for (const path of lines) {
    const lastSep = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    const dir = lastSep === -1 ? "." : path.slice(0, lastSep) || "/"
    const basename = lastSep === -1 ? path : path.slice(lastSep + 1)
    if (!byDir.has(dir)) byDir.set(dir, [])
    byDir.get(dir)!.push(basename)
  }
  const dirs = Array.from(byDir.keys()).sort()
  let out = `${lines.length} files in ${dirs.length} dirs:\n\n`
  for (const dir of dirs.slice(0, FIND_TOTAL_DIR_MAX)) {
    const files = byDir.get(dir)!
    out += `${dir.replace(/\\/g, "/")}/  (${files.length})\n`
    for (const f of files.slice(0, FIND_PER_DIR_MAX)) out += `  ${f}\n`
    if (files.length > FIND_PER_DIR_MAX) out += `  +${files.length - FIND_PER_DIR_MAX}\n`
  }
  if (dirs.length > FIND_TOTAL_DIR_MAX) out += `\n+${dirs.length - FIND_TOTAL_DIR_MAX} more dirs\n`
  return out
})

/** Unified diff with per-file counts, hunks capped per hunk. */
export const gitDiff = filter("git-diff", (diff) => {
  const maxLines = 500
  const result: string[] = []
  let currentFile = ""
  let added = 0
  let removed = 0
  let inHunk = false
  let hunkShown = 0
  let hunkSkipped = 0
  let wasTruncated = false
  outer: for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git")) {
      if (hunkSkipped > 0) {
        result.push(`  ... (${hunkSkipped} lines truncated)`)
        wasTruncated = true
        hunkSkipped = 0
      }
      if (currentFile && (added > 0 || removed > 0)) result.push(`  +${added} -${removed}`)
      const parts = line.split(" b/")
      currentFile = parts.length > 1 ? parts.slice(1).join(" b/") : "unknown"
      result.push(`\n${currentFile}`)
      added = 0
      removed = 0
      inHunk = false
      hunkShown = 0
    } else if (line.startsWith("@@")) {
      if (hunkSkipped > 0) {
        result.push(`  ... (${hunkSkipped} lines truncated)`)
        wasTruncated = true
        hunkSkipped = 0
      }
      inHunk = true
      hunkShown = 0
      result.push(`  ${line}`)
    } else if (inHunk) {
      if (line.startsWith("+") && !line.startsWith("+++")) {
        added += 1
        if (hunkShown < GIT_DIFF_HUNK_MAX_LINES) {
          result.push(`  ${line}`)
          hunkShown += 1
        } else hunkSkipped += 1
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removed += 1
        if (hunkShown < GIT_DIFF_HUNK_MAX_LINES) {
          result.push(`  ${line}`)
          hunkShown += 1
        } else hunkSkipped += 1
      } else if (hunkShown < GIT_DIFF_HUNK_MAX_LINES && !line.startsWith("\\")) {
        if (hunkShown > 0) {
          result.push(`  ${line}`)
          hunkShown += 1
        }
      }
    }
    if (result.length >= maxLines) {
      result.push("\n... (more changes truncated)")
      wasTruncated = true
      break outer
    }
  }
  if (hunkSkipped > 0) {
    result.push(`  ... (${hunkSkipped} lines truncated)`)
    wasTruncated = true
  }
  if (currentFile && (added > 0 || removed > 0)) result.push(`  +${added} -${removed}`)
  if (wasTruncated) result.push("[full diff: rtk git diff --no-compact]")
  return result.join("\n")
})

/** `git status` grouped by staged, modified, untracked and conflict. */
export const gitStatus = filter("git-status", (input) => {
  const lines = input.split("\n")
  if (lines.length === 0 || (lines.length === 1 && !lines[0]!.trim())) return "Clean working tree"
  let branch = ""
  const stagedFiles: string[] = []
  const modifiedFiles: string[] = []
  const untrackedFiles: string[] = []
  const conflictFiles: string[] = []
  let staged = 0
  let modified = 0
  let untracked = 0
  let conflicts = 0
  let inUntrackedSection = false
  for (const raw of lines) {
    if (!raw.trim()) {
      inUntrackedSection = false
      continue
    }
    const longBranch = raw.match(/^On branch (\S+)/)
    if (longBranch) {
      branch = longBranch[1]!
      continue
    }
    if (raw.startsWith("##")) {
      branch = raw.replace(/^##\s*/, "")
      continue
    }
    if (/^Untracked files:/.test(raw)) {
      inUntrackedSection = true
      continue
    }
    if (inUntrackedSection) {
      const path = raw.trim()
      if (!path.startsWith("(")) {
        untracked++
        untrackedFiles.push(path)
      }
      continue
    }
    if (raw.length >= 3 && /^[ MADRCU?!][ MADRCU?!] /.test(raw)) {
      const x = raw[0]!
      const y = raw[1]!
      const file = raw.slice(3)
      if (raw.slice(0, 2) === "??") {
        untracked++
        untrackedFiles.push(file)
        continue
      }
      if ("MADRC".includes(x)) {
        staged++
        stagedFiles.push(file)
      } else if (x === "U") {
        conflicts++
        conflictFiles.push(file)
      }
      if (y === "M" || y === "D") {
        modified++
        modifiedFiles.push(file)
      }
      continue
    }
    const longMatch = raw.match(/^\s*(modified|new file|deleted|renamed|both modified):\s+(.+)$/)
    if (longMatch) {
      const kind = longMatch[1]!
      const path = longMatch[2]!.trim()
      if (kind === "both modified") {
        conflicts++
        conflictFiles.push(path)
      } else if (kind === "modified" || kind === "deleted") {
        modified++
        modifiedFiles.push(path)
      } else if (kind === "new file" || kind === "renamed") {
        staged++
        stagedFiles.push(path)
      }
      continue
    }
  }
  const hasCleanMarker = /nothing to commit/i.test(input)
  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0 && !branch && !hasCleanMarker) return input
  let out = ""
  if (branch) out += `* ${branch}\n`
  if (staged > 0) {
    out += `+ Staged: ${staged} files\n`
    for (const f of stagedFiles) out += `   ${f}\n`
  }
  if (modified > 0) {
    out += `~ Modified: ${modified} files\n`
    for (const f of modifiedFiles) out += `   ${f}\n`
  }
  if (untracked > 0) {
    out += `? Untracked: ${untracked} files\n`
    for (const f of untrackedFiles) out += `   ${f}\n`
  }
  if (conflicts > 0) {
    out += `conflicts: ${conflicts} files\n`
    for (const f of conflictFiles) out += `   ${f}\n`
  }
  if (staged === 0 && modified === 0 && untracked === 0 && conflicts === 0) out += "clean - nothing to commit\n"
  return out.replace(/\n+$/, "")
})

/** `git log` with commit headers, authors, dates, subjects and stat lines kept. */
export const gitLog = filter("git-log", (text) => {
  if (!text) return ""
  const input = String(text)
  const lines = input.split("\n")
  const out: string[] = []
  let skipped = 0
  let inCommit = false
  let subjectSeen = false
  const pushLine = (l: string) => {
    if (out.length < GIT_LOG_MAX_LINES) {
      out.push(l)
      return
    }
    skipped++
  }
  for (const raw of lines) {
    const line = raw.trimEnd()
    const trimmed = line.trim()
    if (/^commit [0-9a-f]{7,40}$/i.test(trimmed) || /^[*|/\\ ]+commit [0-9a-f]{7,40}/i.test(trimmed)) {
      inCommit = true
      subjectSeen = false
      pushLine(line)
      continue
    }
    if (inCommit) {
      if (/^[*|/\\ ]*(Author|Date):/i.test(trimmed)) {
        pushLine(trimmed)
        continue
      }
      if (trimmed === "") continue
      if (!subjectSeen && /^[*|/\\ ]*    \S/.test(line)) {
        pushLine("  Subject: " + trimmed)
        subjectSeen = true
        continue
      }
      if (/^\d+ file\w* changed/.test(trimmed)) {
        pushLine("  " + trimmed)
        continue
      }
      if (/^diff --git /.test(trimmed)) {
        pushLine("  ... diff body omitted")
        continue
      }
      continue
    }
    const graphMatch = trimmed.match(/^[*|/\\ ]+([0-9a-f]{7,40}\s+.+)/i)
    if (graphMatch) {
      pushLine(graphMatch[1]!)
      continue
    }
    if (/^[0-9a-f]{7,40}\s+/.test(trimmed)) {
      pushLine(trimmed)
      continue
    }
    if (/^[*|/\\ ]+$/.test(trimmed) && /[*|/\\]/.test(trimmed)) continue
    pushLine(trimmed)
  }
  if (skipped > 0) out.push(`... (${skipped} more lines)`)
  const result = out.join("\n")
  if (!result && input) return input
  if (result.length > input.length) return input
  return result
})

const DEPRECATION_KEEP = 3
const NPM_WARN_KEEP = 5

const PROGRESS_KINDS = [
  { re: /^Compiling\s+\S+/i, summary: (n: number) => `Compiled ${n} packages` },
  { re: /^(Downloading|Downloaded)\s+\S+|^Fetching\s+/i, summary: (n: number) => `Downloaded ${n} packages` },
  {
    re: /^(Collecting\s+\S+|Using cached\s+\S+|Requirement already satisfied:)/i,
    summary: (n: number) => `Resolved ${n} pip requirement lines`,
  },
]

/** Build output with progress runs collapsed and repeated warnings counted. */
export const buildOutput = filter("build-output", (input) => {
  const out: Array<string | null> = []
  let runKind: (typeof PROGRESS_KINDS)[number] | null = null
  let runLines: string[] = []
  const flushRun = () => {
    if (!runKind) return
    if (runLines.length > 1) out.push(runKind.summary(runLines.length))
    else out.push(...runLines)
    runKind = null
    runLines = []
  }
  let deprecations = 0
  let deprecationSlot = -1
  let npmWarnings = 0
  let npmWarnSlot = -1
  let prevBlank = false
  for (const line of input.split("\n")) {
    const trimmed = line.trim()
    const kind = trimmed ? (PROGRESS_KINDS.find((k) => k.re.test(trimmed)) ?? null) : null
    if (kind) {
      if (runKind !== kind) flushRun()
      runKind = kind
      runLines.push(line)
      prevBlank = false
      continue
    }
    flushRun()
    if (!trimmed) {
      if (!prevBlank) out.push(line)
      prevBlank = true
      continue
    }
    prevBlank = false
    if (/^npm warn deprecated/i.test(trimmed)) {
      deprecations++
      if (deprecations <= DEPRECATION_KEEP) out.push(line)
      else if (deprecationSlot === -1) deprecationSlot = out.push(null) - 1
      continue
    }
    if (/^(npm|yarn) warn/i.test(trimmed)) {
      npmWarnings++
      if (npmWarnings <= NPM_WARN_KEEP) out.push(line)
      else if (npmWarnSlot === -1) npmWarnSlot = out.push(null) - 1
      continue
    }
    out.push(line)
  }
  flushRun()
  if (deprecationSlot !== -1) out[deprecationSlot] = `... +${deprecations - DEPRECATION_KEEP} more deprecated packages`
  if (npmWarnSlot !== -1) out[npmWarnSlot] = `... +${npmWarnings - NPM_WARN_KEEP} more warnings`
  const result = out.filter((l): l is string => l !== null).join("\n").replace(/\n+$/, "")
  return result || input
})

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const RE_FAILURE_HEADER = /^=+ (FAILURES|ERRORS) =+$/

/** Test output with the progress header dropped, everything from FAILURES kept. */
export const pytest = filter("pytest", (input) => {
  const text = input.includes("\x1b") ? input.replace(RE_ANSI_CSI, "") : input
  const lines = text.split("\n")
  const start = lines.findIndex((line) => RE_FAILURE_HEADER.test(line.trim()))
  if (start === -1) return text
  return lines.slice(start).join("\n").replace(/\n+$/, "")
})

const RE_NUMBERED_LINE = /^\s*\d+\|/

/** A line-numbered file dump ("  N|content"), as Cursor or Codex read tools emit: keep head and tail, count the middle. */
export const readNumbered = filter("read-numbered", (input) => {
  const lines = input.split("\n")
  if (lines.length < SMART_TRUNCATE_MIN_LINES) return input
  const head = lines.slice(0, SMART_TRUNCATE_HEAD)
  const tail = lines.slice(lines.length - SMART_TRUNCATE_TAIL)
  const cut = lines.length - head.length - tail.length
  return [...head, `... +${cut} lines truncated (file continues)`, ...tail].join("\n")
})

/** True when most non-empty sampled lines look like "N|content". */
export const isLineNumbered = (lines: readonly string[]) => {
  let hits = 0
  let nonEmpty = 0
  for (const line of lines.slice(0, 100)) {
    if (line.length === 0) continue
    nonEmpty++
    if (RE_NUMBERED_LINE.test(line)) hits++
  }
  return nonEmpty >= 5 && hits / nonEmpty >= READ_NUMBERED_MIN_HIT_RATIO
}

/** Cursor's Glob result list: group the paths by parent directory and show basenames. */
export const searchList = filter("search-list", (input) => {
  const lines = input.split("\n")
  if (lines.length === 0) return input
  const header = lines[0] ?? ""
  const paths: string[] = []
  for (const raw of lines.slice(1)) {
    const trimmed = raw.trim()
    if (trimmed.startsWith("- ")) paths.push(trimmed.slice(2))
  }
  if (paths.length === 0) return input
  const byDir = new Map<string, string[]>()
  for (const path of paths) {
    const slash = path.lastIndexOf("/")
    const dir = slash === -1 ? "." : path.slice(0, slash) || "/"
    const name = slash === -1 ? path : path.slice(slash + 1)
    const names = byDir.get(dir)
    if (names) names.push(name)
    else byDir.set(dir, [name])
  }
  const dirs = [...byDir.keys()].sort()
  let out = `${header}\n${paths.length} files in ${dirs.length} dirs:\n\n`
  for (const dir of dirs.slice(0, SEARCH_LIST_TOTAL_DIR_MAX)) {
    const names = byDir.get(dir) ?? []
    out += `${dir}/ (${names.length}):\n`
    for (const name of names.slice(0, SEARCH_LIST_PER_DIR_MAX)) out += `  ${name}\n`
    if (names.length > SEARCH_LIST_PER_DIR_MAX) out += `  +${names.length - SEARCH_LIST_PER_DIR_MAX}\n`
    out += "\n"
  }
  if (dirs.length > SEARCH_LIST_TOTAL_DIR_MAX) out += `+${dirs.length - SEARCH_LIST_TOTAL_DIR_MAX} more dirs\n`
  return out.replace(/\n+$/, "")
})

const GO_TEST_ACTIONS = new Set([
  "run",
  "pause",
  "cont",
  "pass",
  "bench",
  "fail",
  "output",
  "skip",
  "start",
  "build-output",
  "build-fail",
])

interface GoTestEvent {
  readonly Action?: string
  readonly Package?: string
  readonly Test?: string
  readonly Output?: string
  readonly Elapsed?: number
  readonly ImportPath?: string
  readonly FailedBuild?: string
}

const parseGoTestEvent = (line: string): GoTestEvent | null => {
  // test2json may prefix the first record with a UTF-8 BOM.
  const trimmed = line.trim().replace(/^\uFEFF/, "")
  if (!trimmed.startsWith("{")) return null
  let event: GoTestEvent
  try {
    event = JSON.parse(trimmed) as GoTestEvent
  } catch {
    return null
  }
  if (!event || typeof event !== "object" || typeof event.Action !== "string") return null
  return event
}

/** True when the text begins with a `go test -json` stream. */
export const isGoTestJson = (text: string) => {
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith("go: downloading ")) continue
    const event = parseGoTestEvent(trimmed)
    if (!event || !GO_TEST_ACTIONS.has(event.Action!)) return false
    if (event.Package || event.Test || event.Output !== undefined || event.Elapsed !== undefined) return true
  }
  return false
}

const compactGoPackage = (name: string | undefined) => {
  if (!name) return "unknown"
  const pos = name.lastIndexOf("/")
  return pos === -1 ? name : name.slice(pos + 1)
}

interface GoTestPackage {
  pass: number
  fail: number
  skip: number
  failedTests: string[]
  packageOutput: string[]
  buildErrors: string[]
  buildFailed: boolean
  buildImport: string | undefined
  packageFailed: boolean
}

/** `go test -json`: keep the summary and every output line of a failed test, never truncating failure output. */
export const goTest = filter("go-test", (input) => {
  if (!isGoTestJson(input)) return input
  const packages = new Map<string, GoTestPackage>()
  const buildByImport = new Map<string, string[]>()
  const outputsByTest = new Map<string, string[]>()
  const residual: string[] = []
  const pkgFor = (name: string | undefined) => {
    const key = name || "unknown"
    const existing = packages.get(key)
    if (existing) return existing
    const created: GoTestPackage = {
      pass: 0,
      fail: 0,
      skip: 0,
      failedTests: [],
      packageOutput: [],
      buildErrors: [],
      buildFailed: false,
      buildImport: undefined,
      packageFailed: false,
    }
    packages.set(key, created)
    return created
  }

  for (const raw of input.split("\n")) {
    const event = parseGoTestEvent(raw)
    if (!event || !GO_TEST_ACTIONS.has(event.Action!)) {
      if (raw.trim()) residual.push(raw)
      continue
    }
    if (event.Action === "build-output") {
      if (event.ImportPath && typeof event.Output === "string") {
        const lines = buildByImport.get(event.ImportPath)
        if (lines) lines.push(event.Output.trimEnd())
        else buildByImport.set(event.ImportPath, [event.Output.trimEnd()])
      }
      continue
    }
    if (event.Action === "build-fail") continue
    const pkg = pkgFor(event.Package)
    if (event.Action === "output") {
      if (typeof event.Output !== "string") continue
      if (event.Test) {
        const key = `${event.Package || "unknown"}\u0000${event.Test}`
        const lines = outputsByTest.get(key)
        if (lines) lines.push(event.Output.trimEnd())
        else outputsByTest.set(key, [event.Output.trimEnd()])
      } else if (event.Output.trim()) {
        pkg.packageOutput.push(event.Output.trimEnd())
      }
      continue
    }
    if (event.Action === "pass" && event.Test) {
      pkg.pass++
      continue
    }
    if (event.Action === "skip" && event.Test) {
      pkg.skip++
      continue
    }
    if (event.Action !== "fail") continue
    if (event.Test) {
      pkg.fail++
      pkg.failedTests.push(event.Test)
    } else if (event.FailedBuild) {
      pkg.buildFailed = true
      pkg.buildImport = event.FailedBuild
    } else {
      pkg.packageFailed = true
    }
  }

  let totalPass = 0
  let totalFail = 0
  let totalSkip = 0
  let totalBuildFail = 0
  let totalPkgFail = 0
  for (const pkg of packages.values()) {
    totalPass += pkg.pass
    totalFail += pkg.fail
    totalSkip += pkg.skip
    if (pkg.buildFailed) {
      pkg.buildErrors = buildByImport.get(pkg.buildImport ?? "") ?? []
      totalBuildFail++
    }
    if (pkg.packageFailed && pkg.fail === 0 && !pkg.buildFailed) totalPkgFail++
  }
  if (totalPass === 0 && totalFail === 0 && totalBuildFail === 0 && totalPkgFail === 0) return input

  const out: string[] = []
  let header = `Go test: ${totalPass} passed, ${totalFail + totalBuildFail + totalPkgFail} failed`
  if (totalSkip > 0) header += `, ${totalSkip} skipped`
  out.push(`${header} in ${packages.size} packages`)
  for (const [name, pkg] of packages) {
    if (!pkg.packageFailed || pkg.fail > 0 || pkg.buildFailed) continue
    out.push(`\n${compactGoPackage(name)} [FAIL]`)
    for (const line of pkg.packageOutput) out.push(`  ${line.trim()}`)
  }
  for (const [name, pkg] of packages) {
    if (!pkg.buildFailed) continue
    out.push(`\n${compactGoPackage(name)} [build failed]`)
    for (const line of pkg.buildErrors) {
      const trimmed = line.trim()
      if (trimmed && !trimmed.startsWith("#")) out.push(`  ${trimmed}`)
    }
  }
  for (const [name, pkg] of packages) {
    if (pkg.fail === 0) continue
    out.push(`\n${compactGoPackage(name)} (${pkg.pass} passed, ${pkg.fail} failed)`)
    for (const test of pkg.failedTests) {
      out.push(`  [FAIL] ${test}`)
      for (const line of outputsByTest.get(`${name}\u0000${test}`) ?? []) out.push(`     ${line.trim()}`)
    }
  }
  const residualText = residual.join("\n").replace(/\n+$/, "")
  if (residualText.trim()) out.push(`\n${residualText}`)
  return out.join("\n").replace(/\n+$/, "")
})

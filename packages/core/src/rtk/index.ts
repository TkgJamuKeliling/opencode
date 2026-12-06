// RTK output compression: strip bytes the terminal never showed, pick the filter the text's shape calls
// for, apply it, and never hand back something longer than it was given. Ported from rtk-ai/rtk through
// 9router's open-sse/rtk.

import { DETECT_WINDOW, DISABLED_FILTERS, MIN_COMPRESS_SIZE, NORMALIZE_MIN_CHARS, RAW_CAP, SMART_TRUNCATE_MIN_LINES } from "./constants.js"
import {
  buildOutput,
  dedupLog,
  find,
  gitDiff,
  gitLog,
  gitStatus,
  goTest,
  grep,
  isGoTestJson,
  isLineNumbered,
  ls,
  pytest,
  readNumbered,
  searchList,
  smartTruncate,
  tree,
  type Filter,
} from "./filters.js"

const READ_TOOL_NAMES = new Set(["read", "read_file", "readfile", "read_file_v2", "view", "view_file"])

/** Whether the tool reads file bytes the model may quote back in a later edit. */
export const isReadTool = (name: string | undefined) =>
  typeof name === "string" && READ_TOOL_NAMES.has(name.toLowerCase())

const RE_ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g
const RE_ANSI_OSC = /\x1b\][\s\S]*?(?:\x07|\x1b\\)/g

const normalizeLine = (line: string) => {
  const withoutCr = line.endsWith("\r") ? line.slice(0, -1) : line
  const lastCr = withoutCr.lastIndexOf("\r")
  return (lastCr === -1 ? withoutCr : withoutCr.slice(lastCr + 1)).trimEnd()
}

/** Remove ANSI styling, carriage-return redraws and trailing blanks. */
export const normalize = (text: string) => {
  if (text.length < NORMALIZE_MIN_CHARS) return text
  let out = text
  if (out.includes("\x1b")) out = out.replace(RE_ANSI_OSC, "").replace(RE_ANSI_CSI, "")
  out = out.split("\n").map(normalizeLine).join("\n")
  return out.length < text.length ? out : text
}

const RE_GIT_DIFF = /^diff --git /m
const RE_GIT_DIFF_HUNK = /^@@ /m
const RE_GIT_STATUS = /^On branch |^nothing to commit|^Changes (not |to be )|^Untracked files:/m
const RE_GIT_LOG = /^[*|/\\ ]*commit [0-9a-f]{7,40}$/m
const RE_PORCELAIN = /^[ MADRCU?!][ MADRCU?!] \S/m
const RE_BUILD_OUTPUT =
  /^(npm (warn|error|ERR!)|yarn (warn|error)|\s*Compiling\s+\S+|\s*Downloading\s+\S+|added \d+ package|\[ERROR\]|BUILD (SUCCESS|FAILED)|\s*Finished\s+|Successfully (installed|built)|ERROR:)/im
const RE_TREE_GLYPH = /[├└]──|│  /
const RE_LS_ROW = /^[-dlbcps][rwx-]{9}/m
const RE_LS_TOTAL = /^total \d+$/m
const RE_PYTEST = /=== test session starts/
const RE_NUMBERED = /^\s*\d+\|/
const RE_SEARCH_LIST_HEADER = /^Result of search in '[^']*' \(total \d+ files?\):/

const isGrepLine = (line: string) => {
  const first = line.indexOf(":")
  if (first === -1) return false
  const second = line.indexOf(":", first + 1)
  if (second === -1) return false
  return /^\d+$/.test(line.slice(first + 1, second))
}

const isPathLike = (line: string) => {
  const t = line.trim()
  if (t.length === 0) return false
  if (/^[A-Za-z]:[\\/]/.test(t)) return true
  if (t.includes(":")) return false
  return t.startsWith(".") || t.startsWith("/") || t.includes("/")
}

const countMatches = (text: string, re: RegExp) => (text.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length

const isMostlyPorcelain = (head: string) => {
  const lines = head.split("\n").filter((l) => l.trim())
  if (lines.length < 3) return false
  const numHits = lines.filter((l) => RE_NUMBERED.test(l)).length
  if (numHits / lines.length >= 0.6) return false
  return lines.filter((l) => RE_PORCELAIN.test(l)).length / lines.length >= 0.6
}

const detectFilter = (text: string): Filter | null => {
  const head = text.length > DETECT_WINDOW ? text.slice(0, DETECT_WINDOW) : text
  if (RE_GIT_LOG.test(head)) return gitLog
  if (RE_GIT_DIFF.test(head) || RE_GIT_DIFF_HUNK.test(head)) return gitDiff
  if (RE_GIT_STATUS.test(head)) return gitStatus
  if (RE_PYTEST.test(head)) return pytest
  if (isGoTestJson(head)) return goTest
  if (RE_BUILD_OUTPUT.test(head)) return buildOutput
  if (isMostlyPorcelain(head)) return gitStatus
  const lines = head.split("\n")
  const nonEmpty = lines.filter((l) => l.trim().length > 0)
  if (nonEmpty.slice(0, 5).some(isGrepLine)) return grep
  if (nonEmpty.length >= 3 && nonEmpty.every(isPathLike)) return find
  if (RE_TREE_GLYPH.test(head)) return tree
  if (RE_LS_TOTAL.test(head) || countMatches(head, RE_LS_ROW) >= 3) return ls
  if (RE_SEARCH_LIST_HEADER.test(head)) return searchList
  if (lines.length >= SMART_TRUNCATE_MIN_LINES && isLineNumbered(lines)) return readNumbered
  if (nonEmpty.length >= 5) return dedupLog
  if (text.split("\n").length >= SMART_TRUNCATE_MIN_LINES) return smartTruncate
  return null
}

const autoDetectFilter = (text: string): Filter | null => {
  const fn = detectFilter(text)
  return fn && DISABLED_FILTERS.has(fn.filterName) ? null : fn
}

const safeApply = (fn: Filter, text: string) => {
  try {
    const out = fn(text)
    return typeof out === "string" ? out : text
  } catch {
    return text
  }
}

/** Compress one tool's output. A read, a tiny blob or an oversized one is returned untouched. */
export const compressToolOutput = (text: string, tool: string | undefined) => {
  const bytesIn = text.length
  if (bytesIn < MIN_COMPRESS_SIZE || bytesIn > RAW_CAP) return text
  if (isReadTool(tool)) return text
  // Normalise only when the tool is known: an unknown tool could be a reader under another name.
  const base = tool ? normalize(text) : text
  const fn = autoDetectFilter(base)
  let out = fn ? safeApply(fn, base) : base
  if (out.length === 0 || out.length >= bytesIn) out = base
  if (out.length === 0 || out.length >= bytesIn) return text
  return out
}
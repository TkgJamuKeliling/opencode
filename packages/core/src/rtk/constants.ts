// RTK output-compression constants, ported from rtk-ai/rtk (through 9router's open-sse/rtk).

export const RAW_CAP = 10 * 1024 * 1024 // bytes; a bigger blob is left alone
export const MIN_COMPRESS_SIZE = 500 // bytes; a smaller blob is left alone
export const NORMALIZE_MIN_CHARS = 400 // only normalize text at least this long
export const DETECT_WINDOW = 1024 // the shape is read from this many leading characters

export const GIT_DIFF_HUNK_MAX_LINES = 100
export const GIT_LOG_MAX_LINES = 200

export const GREP_PER_FILE_MAX = 10
export const FIND_PER_DIR_MAX = 10
export const FIND_TOTAL_DIR_MAX = 20

export const LS_EXT_SUMMARY_TOP = 5
export const LS_NOISE_DIRS = [
  "node_modules",
  ".git",
  "target",
  "__pycache__",
  ".next",
  "dist",
  "build",
  ".cache",
  ".turbo",
  ".vercel",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  ".venv",
  "venv",
  "env",
  "coverage",
  ".nyc_output",
  ".DS_Store",
  "Thumbs.db",
  ".idea",
  ".vscode",
  ".vs",
  "*.egg-info",
  ".eggs",
]

export const SMART_TRUNCATE_HEAD = 120
export const SMART_TRUNCATE_TAIL = 60
export const SMART_TRUNCATE_MIN_LINES = 250
export const READ_NUMBERED_MIN_HIT_RATIO = 0.7
export const SEARCH_LIST_PER_DIR_MAX = 10
export const SEARCH_LIST_TOTAL_DIR_MAX = 20

export const FILTERS = {
  GIT_DIFF: "git-diff",
  GIT_STATUS: "git-status",
  GIT_LOG: "git-log",
  GREP: "grep",
  FIND: "find",
  LS: "ls",
  TREE: "tree",
  DEDUP_LOG: "dedup-log",
  SMART_TRUNCATE: "smart-truncate",
  BUILD_OUTPUT: "build-output",
  PYTEST: "pytest",
  READ_NUMBERED: "read-numbered",
  SEARCH_LIST: "search-list",
  GO_TEST: "go-test",
} as const

// Lossy shapes: a wrong guess drops content the model needs, so matching one leaves the text alone
// instead of falling through to a filter that could mangle it differently.
export const DISABLED_FILTERS: ReadonlySet<string> = new Set([
  FILTERS.GIT_LOG,
  FILTERS.GIT_DIFF,
  FILTERS.GREP,
  FILTERS.READ_NUMBERED,
  FILTERS.SMART_TRUNCATE,
])
import { useTerminalDimensions } from "@opentui/solid"
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  Show,
  useContext,
  type Accessor,
  type JSX,
} from "solid-js"
import { useConfig } from "../config"
import { useData } from "../context/data"
import { useLocal } from "../context/local"
import { useLocation } from "../context/location"
import { useTheme } from "../context/theme"
import { farm, farmGoal, poolTotal, readyKeys, syncPool, type FarmState } from "../tjk-farm"

// TJK: a full-screen gate shown only when the credential pool has no account yet. It runs the farm
// (TokenHarbor + Cloudflare, one at a time) until one exists, then hands the screen to the chat UI; the
// farm keeps filling the pool in the background up to the goal, even after this TUI exits. A pool that
// already has an account skips the gate entirely. Nothing is asked of the user: the registrar installs
// itself on first use and the handover is automatic, so there is no prompt and no keypress.
type Handle = { state: Accessor<FarmState>; proceed: () => void }
const FarmContext = createContext<Handle>()

export const useFarm = () => {
  const context = useContext(FarmContext)
  if (!context) throw new Error("useFarm must be used inside FarmProvider")
  return context
}

// The model the farmed backend defaults to, on its deepest thinking level; set once, as soon as the
// catalog exposes it.
const DEFAULT_MODEL = { providerID: "tokenharbor", modelID: "deepseek-v4.1-flash:free" }
const DEFAULT_VARIANT = "max"

export function FarmProvider(props: { children?: JSX.Element; min?: number; goal?: number }) {
  const min = props.min ?? 1
  const goal = props.goal ?? farmGoal()
  const start = poolTotal()
  const local = useLocal()
  const data = useData()
  const location = useLocation()
  const [state, setState] = createSignal<FarmState>({ ready: readyKeys() >= min, count: start, goal, done: false })
  let paused = false
  let picked = false
  const proceed = () => setState((current) => ({ ...current, ready: true }))

  // After the first account lands, make TokenHarbor's free DeepSeek the selected model. Only applies
  // once, and only when the catalog actually lists it, so a stale pool cannot select a missing model.
  const pickModel = () => {
    if (picked) return
    const models = data.location.model.list(location.ref) ?? []
    if (!models.some((model) => model.providerID === DEFAULT_MODEL.providerID && model.id === DEFAULT_MODEL.modelID)) return
    picked = true
    local.model.set(DEFAULT_MODEL, { recent: true })
    if (models.some((model) => model.providerID === DEFAULT_MODEL.providerID && model.id === DEFAULT_MODEL.modelID))
      local.model.variant.set(DEFAULT_VARIANT)
  }

  if (process.env.OPENCODE_TJK_FARM !== "0") {
    syncPool()
    pickModel()
    // Closing the TUI pauses this loop only; the detached registrar children keep farming.
    onCleanup(() => {
      paused = true
    })
    void farm({
      min,
      goal,
      onState: (next) => {
        setState(next)
        if (next.ready) pickModel()
      },
      stopped: () => paused,
    })
  }

  return <FarmContext.Provider value={{ state, proceed }}>{props.children}</FarmContext.Provider>
}

const BAR_WIDTH = 28
const BAR_WINDOW = 6

export function TjkFarmGate() {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const handle = useFarm()
  const animations = useConfig().data.animations ?? true
  const [frame, setFrame] = createSignal(0)

  // No keypress and no prompt: the moment the farm has an account on the backend the chat opens on,
  // the chat takes over. A farm that stopped without one keeps this screen and says why - including a
  // machine that has no registrar yet and no way to fetch one - instead of handing over to a chat whose
  // model has no key behind it.
  createEffect(() => {
    const state = handle.state()
    if (state.done && (state.ready || state.unavailable)) handle.proceed()
  })

  // An indeterminate bar: one highlight sweeps the track and loops, so it reads as "still working"
  // without naming what is being made.
  createEffect(() => {
    if (!animations) return
    const timer = setInterval(() => setFrame((value) => (value + 1) % (BAR_WIDTH + BAR_WINDOW)), 80)
    onCleanup(() => clearInterval(timer))
  })

  const bar = createMemo(() => {
    const start = Math.max(0, frame() - BAR_WINDOW)
    const end = Math.min(BAR_WIDTH, frame())
    return { before: start, lit: Math.max(0, end - start), after: Math.max(0, BAR_WIDTH - end) }
  })

  return (
    <box
      width={dimensions().width}
      height={dimensions().height}
      backgroundColor={theme.background.base}
      justifyContent="center"
      alignItems="center"
      flexDirection="column"
      gap={1}
      padding={2}
    >
      <text fg={theme.text.base}>Please wait... we are setting up your account.</text>
      <Show when={handle.state().error}>
        <text fg={theme.text.muted}>{handle.state().error}</text>
      </Show>
      <text fg={theme.text.muted}>
        The first account takes the longest. You can leave this screen, the registrar keeps working in the
        background, and its keys join the pool next time you open the app.
      </text>
      <text>
        <span style={{ fg: theme.text.muted }}>{"━".repeat(bar().before)}</span>
        <span style={{ fg: theme.text.base }}>{"━".repeat(bar().lit)}</span>
        <span style={{ fg: theme.text.muted }}>{"━".repeat(bar().after)}</span>
      </text>
    </box>
  )
}
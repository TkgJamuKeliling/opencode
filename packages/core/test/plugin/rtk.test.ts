import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { RTKPlugin } from "@opencode/core/plugin/rtk"
import { SessionMessage } from "@opencode/core/session/message"
import { Tool } from "@opencode/core/tool"
import { normalizeContent } from "@opencode/core/tool/runtime"
import { Provider } from "@opencode/core/provider"
import { compressToolOutput, isReadTool } from "@opencode/core/rtk"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const status = [
  "On branch main",
  "",
  "Changes not staged for commit:",
  '  (use "git add <file>..." to update what will be committed)',
  "",
  ...Array.from({ length: 20 }, (_, i) => `\tmodified:   src/file-${i}.ts`),
  "",
  "Untracked files:",
  '  (use "git add <file>..." to include in what will be committed)',
  ...Array.from({ length: 20 }, (_, i) => `\tnew-${i}.ts`),
  "",
  "nothing added to commit but untracked files present",
].join("\n")

test("compresses a shell result and leaves a read or a tiny blob alone", () => {
  expect(isReadTool("read")).toBe(true)
  expect(isReadTool("shell")).toBe(false)
  const compressed = compressToolOutput(status, "shell")
  expect(compressed.length).toBeLessThan(status.length)
  expect(compressed).toContain("Modified: 20 files")
  expect(compressed).toContain("Untracked: 20 files")
  // A read result is never rewritten: the model may quote its bytes back in a later edit.
  expect(compressToolOutput(status, "read")).toBe(status)
  // Below the size floor nothing is touched.
  expect(compressToolOutput("short", "shell")).toBe("short")
})

const context = (): SessionHooks["context"] => ({
  sessionID: Session.ID.make("ses_rtk"),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
  system: [SystemPart.make("Base prompt")],
  messages: [],
  tools: {},
  options: {},
})

const layer = (info: ConstructorParameters<typeof Info>[0]) =>
  makePluginTestLayer(undefined, undefined, [
    Config.node.replace(Config.testLayer([new Document({ type: "document", info: new Info(info) })])),
  ])

const runInstruction = () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    for (const plugin of RTKPlugin.Plugins) yield* plugin.effect(pluginHost)
    const event = context()
    yield* hooks.trigger("session", "context", event)
    return event.system.map((part) => part.text).join("\n")
  })

testEffect(layer({ rtk_instruction: false })).effect("leaves the prompt alone when the instruction is off", () =>
  runInstruction().pipe(Effect.map((text) => expect(text).toBe("Base prompt"))),
)

testEffect(layer({ rtk_instruction: true })).effect("appends the RTK instruction when on", () =>
  runInstruction().pipe(Effect.map((text) => expect(text).toContain("Run shell commands through rtk"))),
)

const runCompress = (text: string) =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    for (const plugin of RTKPlugin.Plugins) yield* plugin.effect(pluginHost)
    const event: PluginHooks.Domains["tool"]["execute.after"] = {
      tool: "shell",
      codemode: false,
      sessionID: Session.ID.make("ses_rtk"),
      agent: Agent.ID.make("build"),
      messageID: SessionMessage.ID.create(),
      id: Tool.CallID.make("call_rtk"),
      input: { command: "git status" },
      status: "completed",
      result: { content: [{ type: "text", text }] },
    }
    yield* hooks.trigger("tool", "execute.after", event)
    return normalizeContent(event.result.content, event.result.output)
      .map((part) => (part.type === "text" ? part.text : ""))
      .join("")
  })

testEffect(layer({ rtk_compress: true })).effect("compresses a completed tool result when on", () =>
  runCompress(status).pipe(Effect.map((text) => expect(text).toContain("Modified: 20 files"))),
)

testEffect(layer({ rtk_compress: false })).effect("leaves the tool result alone when off", () =>
  runCompress(status).pipe(Effect.map((text) => expect(text).toBe(status))),
)

test("compresses a go test -json stream to its failures and summary", () => {
  const pkg = "example.com/mod/internal/service"
  const events = [
    { Action: "run", Test: "TestCreate", Package: pkg },
    {
      Action: "output",
      Test: "TestCreate",
      Package: pkg,
      Output: "    service_test.go:42: create returned an unexpected conflict\n",
    },
    { Action: "fail", Test: "TestCreate", Package: pkg, Elapsed: 0.02 },
    ...Array.from({ length: 12 }, (_, i) => ({ Action: "pass", Test: `TestOk${i}`, Package: pkg })),
    { Action: "fail", Package: pkg },
  ]
  const input = events.map((event) => JSON.stringify(event)).join("\n")
  expect(input.length).toBeGreaterThan(500)
  const compressed = compressToolOutput(input, "shell")
  expect(compressed).toContain("Go test: 12 passed, 1 failed in 1 packages")
  expect(compressed).toContain("[FAIL] TestCreate")
  expect(compressed).toContain("create returned an unexpected conflict")
  expect(compressed).not.toContain("TestOk0")
  expect(compressed.length).toBeLessThan(input.length)
})

test("groups a Cursor search list by directory", () => {
  const paths = Array.from({ length: 60 }, (_, i) => `- src/package-${i % 4}/file-${i}.ts`)
  const input = [`Result of search in '.' (total ${paths.length} files):`, ...paths].join("\n")
  const compressed = compressToolOutput(input, "shell")
  expect(compressed).toContain(`${paths.length} files in 4 dirs:`)
  expect(compressed).toContain("package-0/ (15):")
  expect(compressed.length).toBeLessThan(input.length)
})

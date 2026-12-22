import { expect, it, vi } from "vitest"
import type { ToolDefinition } from "../lib/types.ts"
import * as browser from "@astralbeam/sandbox/browser"
import {
  buildBrowserSandboxTools,
  readBrowserSandboxAttachments,
  resetBrowserSandboxTools,
  type BrowserSandboxTools,
} from "./browser-sandbox-tools.ts"

function browserToolsFixture() {
  const success = { exitCode: 0, stdout: "", stderr: "" }
  const run = vi.fn<browser.BrowserWasmSandboxHandle["run"]>().mockResolvedValue(success)
  const write = vi.fn().mockResolvedValue(undefined)
  const destroy = vi.fn().mockResolvedValue(undefined)
  const controller = new AbortController()
  const handle = {
    signal: controller.signal,
    fs: { write },
    run,
    destroy,
  } as unknown as browser.BrowserWasmSandboxHandle
  const state: BrowserSandboxTools = {
    handle,
    tools: () => ({}),
    manifest: {
      files: [{ fileId: "original", handle: "input.csv", byteSize: 3 }],
      tools: ["action", "json", "render_widget", "sandbox_read_file", "changed"].map((name) => ({
        name,
        parameters: { type: "object" },
      })),
    },
    hydrated: new Set(),
    queue: Promise.resolve(),
    controller,
    download: () => Promise.resolve(new Uint8Array(3)),
    publish: vi.fn(),
    onStatus: vi.fn(),
  }
  const { execute } = buildBrowserSandboxTools(state)["sandbox_run_javascript"]!
  const script = () => Promise.resolve(execute({ code: "run()" }, { toolCallId: "outer-grant" }))
  return { state, handle, run, write, destroy, script, success }
}

it("hydrates files once per workspace and keeps a previous action's outcome unknown", async () => {
  const { state, script, run, write, destroy, success } = browserToolsFixture()
  const deferred = Promise.withResolvers<typeof success>()
  run.mockReturnValueOnce(deferred.promise)
  const previous = script().catch((error: unknown) => error)
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce())
  resetBrowserSandboxTools(state)
  const { handle } = browserToolsFixture()
  state.handle = handle
  await script()
  await script()
  const error = Object.assign(new Error("Unknown outcome"), {
    [browser.BROWSER_TOOL_ACTION_UNKNOWN]: true,
  })
  deferred.reject(error)
  await expect(previous).resolves.toBe(error)
  expect(state.handle).toBe(handle)
  expect(destroy).toHaveBeenCalledOnce()
  expect(write).toHaveBeenCalledOnce()
  expect(handle.fs.write).toHaveBeenCalledOnce()
})

it.each(["current", "removed", "revoked", "schema", "reset", "invalid"])(
  "verifies tool authority after async validation: %s",
  async (change) => {
    const { state, script, run, success } = browserToolsFixture()
    const validation = Promise.withResolvers<unknown>()
    const validate = vi.fn(() => validation.promise)
    const execute = vi.fn<ToolDefinition["execute"]>().mockResolvedValue(null)
    const original = vi.fn()
    const start = vi.fn()
    const tool: ToolDefinition = {
      description: "Host action",
      parameters: { "~standard": { version: 1, vendor: "test", validate } },
      execute: original,
    }
    let declared: Record<string, ToolDefinition> = { action: tool }
    const rerender = vi.fn().mockResolvedValue(null)
    state.tools = () => ({
      ...declared,
      undeclared: tool,
      changed: {
        ...tool,
        parameters: { type: "object", properties: { value: { type: "number" } } },
      },
      sandbox_read_file: tool,
      render_widget: tool,
      json: { description: "Rerender", parameters: { type: "object" }, execute: rerender },
    })
    run.mockImplementation(async ({ tools }) => {
      expect(Object.keys(tools!)).toEqual(["action", "json"])
      await tools!["action"]!({ amount: "7" }, { [browser.BROWSER_TOOL_ACTION_START]: start })
      await tools!["json"]!({}, {})
      return success
    })
    const result = script().catch((error: unknown) => error)
    await vi.waitFor(() => expect(validate).toHaveBeenCalledOnce())
    if (change === "current") declared = { action: { ...tool, execute } }
    if (change === "removed") declared = {}
    if (change === "revoked") state.manifest = undefined
    if (change === "schema") declared = { action: { ...tool, parameters: { type: "object" } } }
    if (change === "reset") resetBrowserSandboxTools(state)
    validation.resolve(
      change === "invalid" ? { issues: [{ message: "no" }] } : { value: { amount: 7 } },
    )
    const current = change === "current"
    const refusal: unknown = expect.any(String)
    const authority = (n: number): unknown =>
      expect.objectContaining({ toolCallId: `outer-grant:${n}` })
    expect(await result).toMatchObject(
      current ? success : change === "invalid" ? { refusal } : { name: "AbortError" },
    )
    expect(original).not.toHaveBeenCalled()
    expect(rerender.mock.calls).toEqual(current ? [[{}, authority(2)]] : [])
    expect(start).toHaveBeenCalledTimes(current ? 1 : 0)
    expect(execute.mock.calls).toEqual(current ? [[{ amount: 7 }, authority(1)]] : [])
  },
)

it("rejects unsafe attachment paths and oversized manifests", () => {
  const file = { fileId: "id", handle: "input.csv", byteSize: 8 * 1024 * 1024 }
  expect(() => readBrowserSandboxAttachments([file, file, file])).toThrow()
  expect(() => readBrowserSandboxAttachments([{ ...file, byteSize: 11 * 1024 * 1024 }])).toThrow()
  expect(() => readBrowserSandboxAttachments([{ ...file, handle: "../private" }])).toThrow()
})

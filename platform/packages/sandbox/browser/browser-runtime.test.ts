import { afterEach, beforeEach, expect, it, vi } from "vitest"
import {
  BROWSER_TOOL_ACTION_START,
  BROWSER_TOOL_ACTION_UNKNOWN,
  type BrowserRuntimeTool,
  type BrowserRuntimeOptions,
} from "./browser-runtime-transport.ts"
import { browserWasmSandbox } from "./browser-wasm-provider.ts"

const makeFrame = () => ({
  srcdoc: "",
  remove: vi.fn(),
  setAttribute: vi.fn(),
  contentWindow: { postMessage: vi.fn<(message: { data: { id: string } }) => void>() },
})
type Frame = ReturnType<typeof makeFrame>
const append = vi.fn((frame: Frame) => receive(frame, { type: "ready" }))
const posted = (frame: Frame, count: number) =>
  vi.waitFor(() => expect(frame.contentWindow.postMessage).toHaveBeenCalledTimes(count), {
    interval: 1,
  })
const unknownAction = { [BROWSER_TOOL_ACTION_UNKNOWN]: true }
const assets = { source: "", assets: {} }
const runtime = { name: "test", load: () => Promise.resolve(assets) }

function receive(frame: Frame, data: object, source = frame.contentWindow, channel?: string) {
  window.dispatchEvent(
    Object.assign(new Event("message"), {
      source,
      data: { channel: channel ?? /"channel":"([^"]+)"/u.exec(frame.srcdoc)?.[1], data },
    }),
  )
}

async function started({
  tools,
  signal,
  ...options
}: BrowserRuntimeOptions & {
  tools?: Record<string, BrowserRuntimeTool>
  signal?: AbortSignal
} = {}) {
  const handle = await browserWasmSandbox(runtime, options).create({})
  const [frame] = append.mock.lastCall!
  const result = handle.run({ code: "", signal, tools: tools ?? {} })
  await posted(frame, 1)
  const { id } = frame.contentWindow.postMessage.mock.calls[0]![0].data
  const tool = (callId: string, name = "allowed") =>
    receive(frame, { type: "tool", id, callId, name, input: {} })
  return { frame, id, result, tool, handle }
}

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget())
  vi.stubGlobal("document", { createElement: makeFrame, documentElement: { append } })
})
afterEach(() => {
  append.mockClear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it("checks runtime integrity and shares verified assets while keeping separate workspaces", async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce({ source: "", assets: { wasm: { base64: "YQ==", sha256: "wrong" } } })
    .mockResolvedValue(assets)
  const provider = browserWasmSandbox({ name: "test", load })
  await expect(provider.create({ id: "first" })).rejects.toThrow("runtime failed to load")
  expect(append).not.toHaveBeenCalled()
  const creating = Promise.all([provider.create({ id: "first" }), provider.create({})])
  await expect(provider.create({ id: "first" })).rejects.toThrow("already exists")
  const [first, second] = await creating
  expect(load).toHaveBeenCalledTimes(2)
  await first.destroy()
  expect(await provider.resume({ id: first.id })).toBeNull()
  expect(await provider.resume({ id: second.id })).toBe(second)
  await second.destroy()
})

it("enforces frame and command ownership before consuming output", async () => {
  const onOutput = vi.fn()
  const { frame, id, result } = await started({ onOutput, maxOutputCharacters: 3 })
  expect(frame.setAttribute).toHaveBeenCalledWith("sandbox", "allow-scripts")
  expect(frame.srcdoc).toContain("connect-src 'none'")
  const message = { type: "output", id, stream: "stdout", text: "bad" }
  receive(frame, message, makeFrame().contentWindow)
  receive(frame, message, frame.contentWindow, "other")
  receive(frame, { ...message, id: "other" })
  expect(onOutput).not.toHaveBeenCalled()
  receive(frame, { ...message, text: "ok" })
  expect(onOutput).toHaveBeenCalledWith({ stream: "stdout", text: "ok" })
  receive(frame, message)
  await expect(result).rejects.toThrow("output limit")
})

it("blocks inherited and replayed tool calls and respects the tool budget", async () => {
  const inherited = vi.fn()
  const allowed = vi.fn(() => null)
  const tools = Object.assign(Object.create({ inherited }) as object, { allowed })
  const { frame, result, tool } = await started({ tools, maxToolCalls: 2 })
  tool("one", "inherited")
  tool("two")
  tool("two")
  await posted(frame, 3)
  tool("over-limit")
  await expect(result).rejects.toMatchObject(unknownAction)
  expect(inherited).not.toHaveBeenCalled()
  expect(allowed).toHaveBeenCalledOnce()
})

it("serializes requests without closing the workspace when a queued operation is cancelled", async () => {
  const { frame, id, result, handle } = await started()
  const controller = new AbortController()
  const queued = handle.run({ code: "", signal: controller.signal })
  controller.abort()
  await expect(queued).rejects.toMatchObject({ name: "AbortError" })
  receive(frame, { type: "result", id, value: { success: true } })
  await expect(result).resolves.toMatchObject({ exitCode: 0 })
  expect(frame.remove).not.toHaveBeenCalled()
})

it("prevents a validating callback from starting after an uncertain action", async () => {
  const validation = Promise.withResolvers<void>()
  const action = vi.fn()
  const delayed: BrowserRuntimeTool = async (_input, context) => {
    await validation.promise
    context[BROWSER_TOOL_ACTION_START]?.()
    action()
  }
  delayed[BROWSER_TOOL_ACTION_START] = true
  const { frame, id, result, tool } = await started({
    tools: { delayed, allowed: () => Promise.reject(new Error("Action failed")) },
  })
  tool("one", "delayed")
  tool("two")
  await posted(frame, 2)
  validation.resolve()
  await posted(frame, 3)
  expect(action).not.toHaveBeenCalled()
  receive(frame, { type: "result", id, value: { success: true } })
  await expect(result).rejects.toMatchObject(unknownAction)
})

it.each([false, true])(
  "stops active callbacks and ignores late replies (timeout=%s)",
  async (timeout) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const deferred = Promise.withResolvers<void>()
    const allowed = vi.fn<BrowserRuntimeTool>(() => deferred.promise)
    const { frame, result, tool } = await started({
      timeoutMs: 25,
      signal: controller.signal,
      tools: { allowed },
    })
    tool("one")
    if (timeout) vi.advanceTimersByTime(25)
    else controller.abort()
    await expect(result).rejects.toMatchObject(unknownAction)
    expect(allowed.mock.calls[0]?.[1]).toMatchObject({ signal: { aborted: true } })
    deferred.resolve()
    await deferred.promise
    expect(frame.remove).toHaveBeenCalledOnce()
    expect(frame.contentWindow.postMessage).toHaveBeenCalledTimes(1)
  },
)

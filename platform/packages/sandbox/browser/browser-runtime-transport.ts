import type { ExecResult } from "@tanstack/ai-sandbox"
import { browserResourceLimits, type BrowserResourceLimits } from "./browser-runtime-files.ts"
import { browserSandboxFrameSource } from "./browser-sandbox-frame.ts"

type BrowserModules = Readonly<Record<string, () => Promise<{ default: string }>>>

/** Trusted, application-supplied worker code and its pinned runtime files. */
export interface BrowserWasmRuntime {
  name: string
  load: () => Promise<{
    source: string
    modules?: BrowserModules
    assets: Readonly<Record<string, { base64: string; sha256: string }>>
  }>
}

export interface BrowserOutputChunk {
  stream: "stdout" | "stderr"
  text: string
}

export interface BrowserRuntimeOptions extends Partial<BrowserResourceLimits> {
  onOutput?: ((output: BrowserOutputChunk) => void) | undefined
}

export interface BrowserRuntimeSandbox {
  frame: HTMLIFrameElement
  channel: string
  limits: BrowserResourceLimits
  onOutput: BrowserRuntimeOptions["onOutput"]
  queue: Promise<unknown>
  lifetime: AbortController
  pending?: BrowserPending
  modules?: BrowserModules | undefined
}

interface BrowserPending extends PromiseWithResolvers<unknown> {
  id: string
  stdout: string
  stderr: string
  tools: ReadonlyMap<string, BrowserRuntimeTool> | undefined
  calls: Set<string>
  controller: AbortController
  bootstrapTimer?: ReturnType<typeof setTimeout>
  actionStarted?: boolean
  unknown?: Error
}

export const BROWSER_TOOL_ACTION_START = Symbol("Browser runtime host action start")
export const BROWSER_TOOL_ACTION_UNKNOWN = Symbol("Browser runtime host action unknown")

export type BrowserRuntimeTool = ((
  input: Record<string, unknown>,
  context: { signal?: AbortSignal; [BROWSER_TOOL_ACTION_START]?: () => void },
) => unknown) & { [BROWSER_TOOL_ACTION_START]?: true }

function unknownBrowserToolAction(pending: BrowserPending) {
  return (pending.unknown ??= Object.assign(
    new Error(
      "A host action may already have changed the application. Its outcome could not be confirmed. Check current state before retrying.",
    ),
    { [BROWSER_TOOL_ACTION_UNKNOWN]: true },
  ))
}

function boundedJson(value: unknown, maximum: number) {
  const serialized = JSON.stringify(value, (key, item: unknown) => {
    if (
      !key.isWellFormed() ||
      key.includes("\0") ||
      (typeof item === "string" && (!item.isWellFormed() || item.includes("\0")))
    )
      throw new Error("Browser tool JSON contains invalid text")
    return item
  })
  if (serialized === undefined || serialized.length > maximum)
    throw new Error("Browser JSON result limit exceeded or unsupported value")
  return JSON.parse(serialized) as unknown
}

async function executeBrowserRuntimeTool(
  sandbox: BrowserRuntimeSandbox,
  pending: BrowserPending,
  message: Record<string, unknown>,
) {
  const { signal } = pending.controller
  const { callId, name, input } = message
  if (
    typeof callId !== "string" ||
    !callId ||
    callId.length > 200 ||
    typeof name !== "string" ||
    !input ||
    typeof input !== "object" ||
    Array.isArray(input)
  )
    throw new Error("Invalid browser runtime tool request")
  if (pending.calls.has(callId)) return
  if (pending.calls.size >= sandbox.limits.maxToolCalls)
    throw new Error("Browser tool call limit exceeded")
  pending.calls.add(callId)
  const result: Record<string, unknown> = {
    operation: "tool-result",
    id: pending.id,
    callId,
  }
  let startedAction = false
  try {
    if (pending.unknown) throw pending.unknown
    const tool = pending.tools?.get(name)
    if (!tool) throw new Error("The browser tool is unavailable")
    const data = boundedJson(input, 200_000) as Record<string, unknown>
    signal.throwIfAborted()
    const started = () => {
      if (pending.unknown) throw pending.unknown
      signal.throwIfAborted()
      startedAction = true
      pending.actionStarted = true
    }
    if (!tool[BROWSER_TOOL_ACTION_START]) started()
    const value = await tool(data, { signal, [BROWSER_TOOL_ACTION_START]: started })
    if (signal.aborted) return
    result.value = boundedJson(value ?? null, 200_000)
  } catch (error) {
    const failure = startedAction ? unknownBrowserToolAction(pending) : error
    result.error =
      failure instanceof Error ? failure.message.slice(0, 8_000) : "Browser tool failed"
  }
  if (!signal.aborted) post(sandbox, result)
}

function post({ frame, channel }: BrowserRuntimeSandbox, data: Record<string, unknown>) {
  frame.contentWindow?.postMessage({ channel, data }, "*")
}

const runtimeAssets = new WeakMap<BrowserWasmRuntime, ReturnType<typeof verifyRuntimeAssets>>()

async function verifyRuntimeAssets(runtime: BrowserWasmRuntime) {
  const { source, assets, modules } = await runtime.load()
  // Opaque-origin workers lack SubtleCrypto, so verify each pinned asset on the host.
  const verified = Object.create(null) as Record<string, string>
  for (const [name, { base64, sha256 }] of Object.entries(assets)) {
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0))
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("")
    if (hash !== sha256) throw new Error("Browser runtime integrity check failed")
    verified[name] = base64
  }
  return { source, assets: verified, modules }
}

async function loadRuntimeFrame(sandbox: BrowserRuntimeSandbox, runtime: BrowserWasmRuntime) {
  let loading = runtimeAssets.get(runtime)
  if (!loading) {
    const timeout = Promise.withResolvers<never>()
    const timer = setTimeout(() => timeout.reject(new Error("Runtime download timed out")), 120_000)
    loading = Promise.race([verifyRuntimeAssets(runtime), timeout.promise]).finally(() =>
      clearTimeout(timer),
    )
    runtimeAssets.set(runtime, loading)
    void loading.catch(() => runtimeAssets.delete(runtime))
  }
  const { source, assets, modules } = await loading
  const { frame, channel, limits, lifetime } = sandbox
  if (lifetime.signal.aborted || !sandbox.pending) return
  sandbox.modules = modules
  // A page CSP can block the srcdoc bootstrap before it can report its own failure.
  sandbox.pending.bootstrapTimer = setTimeout(() => {
    disposeBrowserRuntimeSandbox(
      sandbox,
      new Error("Browser sandbox frame blocked. Check the page Content Security Policy."),
    )
  }, 5_000)
  frame.srcdoc = browserSandboxFrameSource({
    channel,
    source,
    initialize: { operation: "initialize", assets, limits },
  })
  document.documentElement.append(frame)
}

export function disposeBrowserRuntimeSandbox(
  sandbox: BrowserRuntimeSandbox,
  error: unknown = new Error("Browser sandbox was disposed"),
) {
  const { lifetime, pending, frame } = sandbox
  if (lifetime.signal.aborted) return
  lifetime.abort(error)
  pending?.controller.abort(error)
  pending?.reject(error)
  frame.remove()
}

async function receive(sandbox: BrowserRuntimeSandbox, event: MessageEvent) {
  const { frame, channel, pending, limits } = sandbox
  const envelope = event.data as { channel?: unknown; data?: Record<string, unknown> } | null
  if (event.source !== frame.contentWindow || envelope?.channel !== channel || !envelope.data)
    return
  const message = envelope.data
  if (message.type === "failure") throw new Error("Browser runtime failed to start")
  if (!pending) return
  if (!pending.id && message.type === "booting") return clearTimeout(pending.bootstrapTimer)
  if (!pending.id && message.type === "ready") return pending.resolve(undefined)
  if (!pending.id || message.id !== pending.id) return
  if (message.type === "module") {
    const { name, callId } = message
    const { modules } = sandbox
    if (typeof name !== "string" || !modules || !Object.hasOwn(modules, name))
      throw new Error("Unknown browser module")
    const reply = { operation: "tool-result", id: pending.id, callId }
    const result = await modules[name]!().then(
      ({ default: value }) => ({ value }),
      () => ({ error: `Could not load ${name}` }),
    )
    if (!pending.controller.signal.aborted) post(sandbox, { ...reply, ...result })
    return
  }
  if (message.type === "tool") return executeBrowserRuntimeTool(sandbox, pending, message)
  if (message.type === "error")
    return pending.reject(new Error("Browser runtime workspace operation failed"))
  if (message.type === "result") return pending.resolve(message.value)
  if (message.type !== "output") return
  const { stream, text } = message
  if ((stream !== "stdout" && stream !== "stderr") || typeof text !== "string")
    throw new Error("Invalid browser runtime output")
  if (pending.stdout.length + pending.stderr.length + text.length > limits.maxOutputCharacters)
    throw new Error("Browser output limit exceeded. Interpreter and workspace were reset.")
  const output = text.toWellFormed().replaceAll("\0", "�")
  pending[stream] += output
  sandbox.onOutput?.({ stream, text: output })
}

export function createBrowserRuntimeSandbox(
  runtime: BrowserWasmRuntime,
  options: BrowserRuntimeOptions,
  signal?: AbortSignal,
) {
  if (typeof document === "undefined")
    throw new Error("Browser runtime requires a browser document")
  const frame = document.createElement("iframe")
  frame.hidden = true
  frame.title = runtime.name
  frame.setAttribute("sandbox", "allow-scripts")
  frame.referrerPolicy = "no-referrer"
  const sandbox: BrowserRuntimeSandbox = {
    frame,
    channel: crypto.randomUUID(),
    limits: browserResourceLimits(options),
    onOutput: options.onOutput,
    queue: Promise.resolve(),
    lifetime: new AbortController(),
  }
  window.addEventListener(
    "message",
    (event) => {
      void receive(sandbox, event).catch((error: unknown) =>
        disposeBrowserRuntimeSandbox(sandbox, error),
      )
    },
    { signal: sandbox.lifetime.signal },
  )
  sandbox.queue = exchange(sandbox, signal)
  void loadRuntimeFrame(sandbox, runtime).catch(() =>
    disposeBrowserRuntimeSandbox(sandbox, new Error("Browser runtime failed to load")),
  )
  return sandbox
}

function browserReply(
  pending: BrowserPending,
  value: unknown,
  maximum: number,
): ExecResult & { value?: unknown } {
  const { stdout, stderr } = pending
  if (!pending.tools) return { stdout, stderr, exitCode: 0, value }
  const result = value as { success?: unknown; error?: string; value?: unknown } | null
  if (
    !result ||
    typeof result !== "object" ||
    typeof result.success !== "boolean" ||
    ("error" in result && (typeof result.error !== "string" || result.error.length > 8_000))
  )
    throw new Error("Invalid browser sandbox execution result")
  if (!result.success && pending.actionStarted) throw unknownBrowserToolAction(pending)
  return {
    exitCode: result.success ? 0 : 1,
    stdout,
    stderr: stderr + (result.error ? result.error.toWellFormed().replaceAll("\0", "�") + "\n" : ""),
    ...(result.value !== undefined ? { value: boundedJson(result.value, maximum) } : {}),
  }
}

async function exchange(
  sandbox: BrowserRuntimeSandbox,
  signal?: AbortSignal,
  message?: Record<string, unknown>,
  tools?: ReadonlyMap<string, BrowserRuntimeTool>,
) {
  signal?.throwIfAborted()
  sandbox.lifetime.signal.throwIfAborted()
  const pending: BrowserPending = {
    ...Promise.withResolvers<unknown>(),
    id: message ? crypto.randomUUID() : "",
    controller: new AbortController(),
    calls: new Set(),
    tools,
    stdout: "",
    stderr: "",
  }
  sandbox.pending = pending
  const fail = (name: string) =>
    disposeBrowserRuntimeSandbox(sandbox, new DOMException("Browser runtime stopped", name))
  const abort = () => fail("AbortError")
  const timer = setTimeout(() => fail("TimeoutError"), message ? sandbox.limits.timeoutMs : 120_000)
  signal?.addEventListener("abort", abort, { once: true })
  try {
    if (message) post(sandbox, { ...message, id: pending.id })
    const value = await pending.promise
    signal?.throwIfAborted()
    sandbox.lifetime.signal.throwIfAborted()
    if (pending.unknown) throw pending.unknown
    return browserReply(pending, value, sandbox.limits.maxResultCharacters)
  } catch (error) {
    throw pending.actionStarted ? unknownBrowserToolAction(pending) : error
  } finally {
    clearTimeout(timer)
    clearTimeout(pending.bootstrapTimer)
    signal?.removeEventListener("abort", abort)
    delete sandbox.pending
    pending.controller.abort()
  }
}

export function requestBrowserRuntime(
  sandbox: BrowserRuntimeSandbox,
  signal: AbortSignal | undefined,
  message: Record<string, unknown>,
  tools?: ReadonlyMap<string, BrowserRuntimeTool>,
) {
  // Only race cancellation while queued. Active actions must settle through exchange.
  const waiting = Promise.withResolvers<never>()
  const cancel = () => waiting.reject(signal?.reason)
  signal?.addEventListener("abort", cancel, { once: true })
  const result = sandbox.queue.then(() => {
    signal?.removeEventListener("abort", cancel)
    return exchange(sandbox, signal, message, tools)
  })
  sandbox.queue = result.then(
    () => undefined,
    () => undefined,
  )
  return signal ? Promise.race([result, waiting.promise]) : result
}

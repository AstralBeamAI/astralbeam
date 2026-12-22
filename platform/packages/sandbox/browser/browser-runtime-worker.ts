import type { BrowserOutputChunk } from "./browser-runtime-transport.ts"
import {
  type BrowserFileRequest,
  type BrowserResourceLimits,
  createBrowserWorkspace,
  operateBrowserWorkspaceFile,
  type BrowserWorkspace,
} from "./browser-runtime-files.ts"

export {
  listBrowserWorkspaceFiles,
  readBrowserWorkspaceFile,
  writeBrowserWorkspaceFile,
  type BrowserWorkspace,
  type BrowserWorkspaceEntry,
} from "./browser-runtime-files.ts"

export interface BrowserRuntimeCommand {
  code: string
  toolNames: readonly string[]
  loadModule: (name: string) => Promise<string>
  callTool: (name: string, input: Record<string, unknown>) => Promise<unknown>
  onOutput: (output: BrowserOutputChunk) => void
}

type BrowserRuntimeResult = { success: boolean; value?: unknown; error?: string }
type BrowserRuntimeExecutor = (
  command: BrowserRuntimeCommand,
) => BrowserRuntimeResult | Promise<BrowserRuntimeResult>

/** Initialize once per workspace. The adapter enforces its engine's memory and stack limits. */
export type BrowserRuntimeWorkerInitializer = (
  options: WorkerInitialization & { workspace: BrowserWorkspace },
) => BrowserRuntimeExecutor | Promise<BrowserRuntimeExecutor>

interface WorkerCommandMessage
  extends BrowserFileRequest, Pick<BrowserRuntimeCommand, "code" | "toolNames"> {
  id: string
  callId: string
  value?: unknown
  error?: string
}

interface WorkerInitialization {
  operation: "initialize"
  assets: Readonly<Record<string, string>>
  limits: BrowserResourceLimits
}

async function initializeRuntimeWorker(
  options: WorkerInitialization,
  initialize: BrowserRuntimeWorkerInitializer,
) {
  const workspace = createBrowserWorkspace(options.limits)
  const run = await initialize({ ...options, workspace })
  const calls = new Map<string, PromiseWithResolvers<unknown>>()
  let active: string | undefined
  let sequence = 0

  async function execute(message: WorkerCommandMessage) {
    const { id, operation, code, toolNames } = message
    if (operation === "tool-result") {
      if (id !== active) return
      const deferred = calls.get(message.callId)
      if (message.error !== undefined) deferred?.reject(new Error(message.error))
      else deferred?.resolve(message.value)
      return
    }
    if (active) return
    active = id
    // Stream the first log immediately, then batch tight loops before crossing both message ports.
    let buffered: BrowserOutputChunk | undefined
    let lastFlush = -Infinity
    const flush = () => {
      if (!buffered) return
      postMessage({ type: "output", id, ...buffered })
      buffered = undefined
      lastFlush = performance.now()
    }
    const request = (type: "tool" | "module", name: string, input?: Record<string, unknown>) => {
      flush()
      const callId = String(++sequence)
      const deferred = Promise.withResolvers<unknown>()
      calls.set(callId, deferred)
      postMessage({ type, id, callId, name, input })
      return deferred.promise.finally(() => calls.delete(callId))
    }
    try {
      const value =
        operation === "run"
          ? await run({
              code,
              toolNames,
              callTool: (name, input) => request("tool", name, input),
              loadModule: async (name) => {
                const source = await request("module", name)
                if (typeof source !== "string") throw new Error("Invalid module source")
                return source
              },
              onOutput: ({ stream, text }) => {
                if (buffered?.stream !== stream) flush()
                buffered = { stream, text: (buffered?.text ?? "") + text }
                if (performance.now() - lastFlush >= 16 || buffered.text.length >= 4096) flush()
              },
            })
          : operateBrowserWorkspaceFile({ ...message, workspace })
      flush()
      // A runtime must not report success while a host action is still pending.
      if (calls.size) throw new Error("Unsettled tool call")
      postMessage({ type: "result", id, value })
    } catch {
      postMessage({ type: "error", id })
    } finally {
      active = undefined
      calls.clear()
    }
  }
  self.onmessage = (event: MessageEvent<WorkerCommandMessage>) => {
    void execute(event.data)
  }
  postMessage({ type: "ready" })
}

export function registerBrowserRuntimeWorker(initialize: BrowserRuntimeWorkerInitializer) {
  self.onmessage = (event: MessageEvent<WorkerInitialization>) => {
    if (event.data.operation !== "initialize") return
    self.onmessage = null
    void initializeRuntimeWorker(event.data, initialize).catch(() =>
      postMessage({ type: "failure" }),
    )
  }
}

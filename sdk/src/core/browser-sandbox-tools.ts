import type { ToolDefinition, ToolExecutionContext } from "../lib/types.ts"
import type { UploadedChatFile } from "../api/generated/api.ts"
import {
  BROWSER_TOOL_ACTION_START,
  BROWSER_TOOL_ACTION_UNKNOWN,
  browserJavaScriptSandbox,
  type BrowserRuntimeTool,
  type BrowserWasmSandboxHandle,
  type BrowserOutputChunk,
  browserSandboxPath,
} from "@astralbeam/sandbox/browser"
import {
  ASK_QUESTIONNAIRE_TOOL,
  RENDER_WIDGET_TOOL,
  SANDBOX_PUBLISH_ARTIFACT_TOOL,
  SANDBOX_RUN_JAVASCRIPT_TOOL,
} from "./protocol.ts"
import { executeHostTool } from "./agent-tools.ts"
import { SANDBOX_TOOLS } from "./sandbox.ts"
import { canonicalInterruptJson } from "@tanstack/ai/client"
import { resolveHostTool, toJsonSchema } from "./schema.ts"
import type { SandboxStatus } from "./types.ts"

const limits = { code: 256_000, path: 512 }
const maxFileBytes = 10 * 1024 * 1024

function browserTool(name: string, title: string, description: string, key: keyof typeof limits) {
  return {
    name,
    description,
    metadata: { title },
    inputSchema: {
      type: "object" as const,
      properties: { [key]: { type: "string", minLength: 1, maxLength: limits[key] } },
      required: [key],
      additionalProperties: false,
    },
  }
}

const reserved = new Set([...SANDBOX_TOOLS, RENDER_WIDGET_TOOL, ASK_QUESTIONNAIRE_TOOL])

export function getBrowserSandboxToolDefinitions(hostTools: readonly { name: string }[] = []) {
  const names = hostTools.map(({ name }) => name).filter((name) => !reserved.has(name))
  const description =
    "Run an async JavaScript function body in the browser and return JSON. Fresh variables per run. " +
    "Files persist in /workspace until stop or timeout. Originals in /workspace/uploads are read-only. " +
    "Use files.readText/writeText for text and CSV, files.readFile/writeFile for bytes, and files.listFiles(). " +
    "No Buffer, DOM, network, shell or installs. " +
    "SQLite: const SQL=await (await import('sql.js')).default(); const db=new SQL.Database(files.readFile(path)); " +
    "try { return db.exec(query) } finally { db.close() }. Parquet: await (await import('hyparquet')).parquetReadObjects(" +
    "{file:files.readFile(path).buffer,rowEnd:100}). Convert bigint to strings for JSON. " +
    "For Excel use const XLSX = await import('xlsx'); XLSX.read(files.readFile(path), " +
    "{type:'array', sheetStubs:true}). Cell type 'z' has no stored value. Preview large sheets with sheetRows. Save with " +
    "files.writeFile(path, XLSX.write(book,{type:'buffer',bookType:'xlsx',compression:true})). For Word and PowerPoint " +
    "await import('fflate') for unzipSync (filter to needed XML files) and strFromU8, and await import('@xmldom/xmldom') " +
    "for DOMParser. Publish via sandbox_publish_artifact." +
    (names.length
      ? ` Finish file work before calling await tools.call(name, input) for: ${names.join(", ")}.`
      : "")
  return [
    browserTool(SANDBOX_RUN_JAVASCRIPT_TOOL, "Run JavaScript", description, "code"),
    browserTool(
      SANDBOX_PUBLISH_ARTIFACT_TOOL,
      "Publish artifact",
      "Publish a workspace file as a durable conversation download.",
      "path",
    ),
  ]
}

type Attachment = Pick<UploadedChatFile, "fileId" | "byteSize"> & { handle: string }
type ActiveToolContext = ToolExecutionContext & { signal: AbortSignal }

export interface BrowserSandboxTools {
  handle?: BrowserWasmSandboxHandle | undefined
  manifest?: { files: Attachment[]; tools: { name: string; parameters: unknown }[] } | undefined
  hydrated: Set<string>
  queue: Promise<unknown>
  controller: AbortController
  toolCallId?: string | undefined
  tools: (toolCallId?: string) => Record<string, ToolDefinition>
  download: (fileId: string, signal: AbortSignal) => Promise<Uint8Array>
  publish: (bytes: Uint8Array, context: ActiveToolContext) => Promise<UploadedChatFile>
  onStatus: (status: SandboxStatus) => void
  onOutput?: ((output: BrowserOutputChunk & { toolCallId: string }) => void) | undefined
}

export function resetBrowserSandboxTools(state: BrowserSandboxTools) {
  state.controller.abort()
  state.controller = new AbortController()
  state.queue = Promise.resolve()
  if (state.handle) void state.handle.destroy().catch(() => undefined)
  state.handle = undefined
  state.toolCallId = undefined
  state.hydrated.clear()
}

export function readBrowserSandboxAttachments(files: Attachment[]) {
  if (!Array.isArray(files)) throw new Error("Missing browser sandbox attachments")
  let totalBytes = 0
  return files.map(({ fileId, handle, byteSize }) => {
    totalBytes += byteSize
    if (
      typeof fileId !== "string" ||
      !fileId ||
      typeof handle !== "string" ||
      !/^[\w.-]{1,100}$/u.test(handle) ||
      handle === "." ||
      handle === ".." ||
      !Number.isSafeInteger(byteSize) ||
      byteSize < 0 ||
      byteSize > maxFileBytes ||
      totalBytes > 20 * 1024 * 1024
    )
      throw new Error("Invalid browser sandbox attachment manifest")
    return { fileId, handle, byteSize }
  })
}

async function hydrateWorkspace(
  state: BrowserSandboxTools,
  signal: AbortSignal,
  files: Attachment[],
) {
  if (!state.handle) {
    state.onStatus("starting")
    signal.throwIfAborted()
    const workspace = state.controller.signal
    const handle = await browserJavaScriptSandbox({
      // A compressed spreadsheet can expand into tens of MiB of XML and cell objects.
      memoryLimit: 96 * 1024 * 1024,
      onOutput: (output) => {
        if (!workspace.aborted && state.toolCallId)
          state.onOutput?.({ ...output, toolCallId: state.toolCallId })
      },
    }).create({ signal })
    if (signal.aborted) {
      await handle.destroy()
      signal.throwIfAborted()
    }
    state.handle = handle
    state.onStatus("ready")
    signal.throwIfAborted()
  }
  const handle = state.handle
  for (const file of files) {
    const key = `${file.fileId}:${file.handle}`
    if (state.hydrated.has(key)) continue
    const bytes = await state.download(file.fileId, signal)
    if (bytes.byteLength !== file.byteSize) throw new Error("The attachment size changed")
    try {
      await handle.fs.write(`uploads/${file.handle}`, bytes, { signal })
    } catch (error) {
      await handle.destroy()
      throw error
    }
    signal.throwIfAborted()
    state.hydrated.add(key)
  }
  return handle
}

function browserSandboxHostTools(state: BrowserSandboxTools, context: ActiveToolContext) {
  const callbacks = Object.create(null) as Record<string, BrowserRuntimeTool>
  const tools = () => state.tools(context.toolCallId)
  const manifest = state.manifest
  const current = tools()
  let sequence = 0
  for (const { name, parameters: schema } of manifest?.tools ?? []) {
    if (reserved.has(name) || !Object.hasOwn(current, name)) continue
    const { parameters } = current[name]!
    if (canonicalInterruptJson(schema) !== canonicalInterruptJson(toJsonSchema(parameters)))
      continue
    const callback: BrowserRuntimeTool = (
      input,
      { signal: inner, [BROWSER_TOOL_ACTION_START]: start },
    ) => {
      const signal = inner ? AbortSignal.any([context.signal, inner]) : context.signal
      return executeHostTool(
        name,
        parameters,
        input,
        { signal, toolCallId: context.toolCallId && `${context.toolCallId}:${++sequence}` },
        () => resolveHostTool(state.manifest === manifest ? tools() : {}, name, parameters),
        start,
      )
    }
    callback[BROWSER_TOOL_ACTION_START] = true
    callbacks[name] = callback
  }
  return callbacks
}

function queueBrowserTool(
  state: BrowserSandboxTools,
  key: keyof typeof limits,
  input: Record<string, unknown>,
  incoming: ToolExecutionContext = {},
) {
  const workspace = state.controller.signal
  const signal = incoming.signal ? AbortSignal.any([workspace, incoming.signal]) : workspace
  const context = { ...incoming, signal }
  const manifest = state.manifest
  const result = state.queue.then(async () => {
    signal.throwIfAborted()
    state.toolCallId = incoming.toolCallId
    let publishing = false
    try {
      const value = input[key]
      if (typeof value !== "string" || !value || value.length > limits[key])
        return { refusal: `Invalid browser sandbox tool ${key}` }
      if (!manifest || manifest !== state.manifest)
        return { refusal: "Browser sandbox context unavailable." }
      if (key === "code") {
        const tools = browserSandboxHostTools(state, context)
        const handle = await hydrateWorkspace(state, signal, manifest.files)
        const started = performance.now()
        const run = await handle.run({ code: value, signal, tools })
        signal.throwIfAborted()
        return { ...run, durationMs: Math.round(performance.now() - started), cwd: "/workspace" }
      }
      const path = browserSandboxPath(value)
      const handle = await hydrateWorkspace(
        state,
        signal,
        manifest.files.filter((file) => path === `/workspace/uploads/${file.handle}`),
      )
      const bytes = await handle.fs.readBytes(path, { signal })
      signal.throwIfAborted()
      if (bytes.byteLength > maxFileBytes) return { refusal: "Artifacts are limited to 10 MiB." }
      publishing = true
      const { fileId, mimeType, byteSize } = await state.publish(bytes, context)
      signal.throwIfAborted()
      const relativePath = path.slice("/workspace/".length)
      return { path, relativePath, fileId, mimeType, size: byteSize }
    } catch (error) {
      if (workspace.aborted) throw error
      const uncertain = error instanceof Error && BROWSER_TOOL_ACTION_UNKNOWN in error
      const aborted = signal.aborted || (error instanceof Error && error.name === "AbortError")
      const handle = state.handle
      const reset = uncertain || aborted || !handle || handle.signal.aborted
      if (reset) resetBrowserSandboxTools(state)
      if (!handle) state.onStatus("error")
      if (uncertain || aborted) throw error
      if (publishing)
        throw new Error("Artifact upload unconfirmed. Check the conversation files.", {
          cause: error,
        })
      if (!handle)
        return {
          refusal:
            "Browser sandbox failed to start. Check browser support and the page Content Security Policy.",
        }
      return {
        refusal: reset
          ? "Browser execution failed. The interpreter and workspace were reset."
          : "Browser execution failed. Check the path, file type and resource limits.",
      }
    } finally {
      if (!workspace.aborted) state.toolCallId = undefined
    }
  })
  state.queue = result.catch(() => undefined)
  return result
}

export function buildBrowserSandboxTools(state: BrowserSandboxTools) {
  const tools: Record<string, ToolDefinition> = {}
  for (const { name, inputSchema, ...tool } of getBrowserSandboxToolDefinitions()) {
    const key = name === SANDBOX_RUN_JAVASCRIPT_TOOL ? "code" : "path"
    tools[name] = {
      ...tool,
      parameters: inputSchema,
      execute: (input, context) => queueBrowserTool(state, key, input, context),
    }
  }
  return tools
}

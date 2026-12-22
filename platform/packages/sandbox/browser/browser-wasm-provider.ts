import type {
  ExecResult,
  SandboxCapabilities,
  SandboxHandle,
  SandboxProvider,
  SandboxFs,
  SandboxFsOptions,
} from "@tanstack/ai-sandbox"
// TanStack exports its errors only through its Node-dependent root entry.
// https://github.com/TanStack/ai/blob/main/packages/ai-sandbox/package.json
import { UnsupportedCapabilityError } from "../node_modules/@tanstack/ai-sandbox/dist/esm/errors.js"

import { browserSandboxPath } from "./browser-runtime-files.ts"
import { BROWSER_JAVASCRIPT_WASM_HASH } from "./browser-javascript-assets.ts"
import {
  createBrowserRuntimeSandbox,
  disposeBrowserRuntimeSandbox,
  type BrowserRuntimeOptions,
  type BrowserRuntimeTool,
  requestBrowserRuntime,
  type BrowserRuntimeSandbox,
  type BrowserWasmRuntime,
} from "./browser-runtime-transport.ts"

export interface BrowserWasmSandboxHandle extends SandboxHandle {
  readonly signal: AbortSignal
  run: (input: {
    code: string
    tools?: Readonly<Record<string, BrowserRuntimeTool>>
    signal?: AbortSignal | undefined
  }) => Promise<ExecResult & { value?: unknown }>
}

const capabilities: SandboxCapabilities = {
  fs: true,
  exec: false,
  env: false,
  ports: false,
  backgroundProcesses: false,
  writableStdin: false,
  killableProcesses: false,
  snapshots: false,
  networkPolicy: false,
  durableFilesystem: false,
  fork: false,
}

function browserSandboxFilesystem(sandbox: BrowserRuntimeSandbox): SandboxFs {
  const { maxFileBytes, maxFiles } = sandbox.limits
  const request = async (
    operation: string,
    path: string,
    options?: SandboxFsOptions,
    fields?: { bytes?: Uint8Array; to?: string },
  ) => {
    const query = { operation, path: browserSandboxPath(path), ...fields }
    const { value } = await requestBrowserRuntime(sandbox, options?.signal, query)
    return { value, path: query.path }
  }
  const invalid = (kind: string) => new Error(`Invalid browser sandbox ${kind} result`)
  const readBytes: SandboxFs["readBytes"] = async (path, options) => {
    const { value } = await request("read", path, options)
    if (!(value instanceof Uint8Array) || value.byteLength > maxFileBytes) throw invalid("file")
    return value
  }
  return {
    read: async (path, options) => new TextDecoder().decode(await readBytes(path, options)),
    readBytes,
    write: async (path, data, options) => {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
      if (bytes.byteLength > maxFileBytes) throw new Error("Browser file limit exceeded")
      // postMessage clones the entire backing buffer, including bytes outside a subview.
      await request("write", path, options, {
        bytes: bytes.buffer.byteLength === bytes.byteLength ? bytes : new Uint8Array(bytes),
      })
    },
    list: async (path, options) => {
      const { value: entries, path: root } = await request("list", path, options)
      if (!Array.isArray(entries) || entries.length > maxFiles) throw invalid("directory")
      return entries.map((value: unknown) => {
        if (typeof value !== "string") throw invalid("directory")
        const directory = value.endsWith("/")
        const name = directory ? value.slice(0, -1) : value
        if (!name || /[\0/\\]/u.test(name) || name === "." || name === "..")
          throw invalid("directory")
        return {
          name,
          path: browserSandboxPath(`${root}/${name}`),
          type: directory ? "dir" : "file",
        }
      })
    },
    mkdir: async (path, options) => {
      await request("mkdir", path, options)
    },
    remove: async (path, options) => {
      await request("remove", path, options)
    },
    rename: async (from, to, options) => {
      await request("rename", from, options, { to: browserSandboxPath(to) })
    },
    exists: async (path, options) => (await request("exists", path, options)).value === true,
  }
}

export function browserWasmSandbox(
  runtime: BrowserWasmRuntime,
  options: BrowserRuntimeOptions = {},
) {
  const { name } = runtime
  const instances = new Map<string, { handle?: BrowserWasmSandboxHandle; destroy: () => void }>()
  const unsupported = (capability: string, signal?: AbortSignal): Promise<never> =>
    Promise.resolve().then(() => {
      signal?.throwIfAborted()
      throw new UnsupportedCapabilityError(
        name,
        capability,
        capability === "exec" ? "Use handle.run({ code }) to execute code." : undefined,
      )
    })
  const git = () => unsupported("git")
  return {
    name,
    capabilities: () => ({ ...capabilities }),
    create: async (configuration) => {
      const { id = crypto.randomUUID(), signal: creating, workspace, policy, env } = configuration
      creating?.throwIfAborted()
      if (workspace !== undefined) return unsupported("workspace")
      if (policy !== undefined) return unsupported("policy")
      if (env && Object.keys(env).length) return unsupported("env")
      if (instances.has(id)) throw new Error("A browser sandbox with this ID already exists")
      const sandbox = createBrowserRuntimeSandbox(runtime, options, creating)
      const signal = sandbox.lifetime.signal
      const destroy = () => disposeBrowserRuntimeSandbox(sandbox)
      instances.set(id, { destroy })
      signal.addEventListener("abort", () => instances.delete(id), { once: true })
      try {
        await sandbox.queue
        creating?.throwIfAborted()
        signal.throwIfAborted()
      } catch (error) {
        destroy()
        throw error
      }
      const handle: BrowserWasmSandboxHandle = {
        id,
        provider: name,
        signal,
        workspaceRoot: "/workspace",
        capabilities: { ...capabilities },
        fs: browserSandboxFilesystem(sandbox),
        run: async ({ code, signal, tools }) => {
          signal?.throwIfAborted()
          if (typeof code !== "string" || code.length > 256_000)
            throw new Error("Browser code limit exceeded")
          const allowed = new Map(Object.entries(tools ?? {}))
          const toolNames = [...allowed.keys()]
          if (toolNames.length > 1_000 || toolNames.some((name) => !name || name.length > 200))
            throw new Error("Invalid browser tool declarations")
          const command = { operation: "run", code, toolNames }
          return requestBrowserRuntime(sandbox, signal, command, allowed)
        },
        process: {
          exec: (_command, options) => unsupported("exec", options?.signal),
          spawn: (_command, options) => unsupported("backgroundProcesses", options?.signal),
        },
        env: { set: () => unsupported("env") },
        ports: { connect: () => unsupported("ports") },
        git: { clone: git, status: git, add: git, commit: git, push: git, pull: git, branch: git },
        destroy: () => Promise.resolve(destroy()),
      }
      instances.set(id, { destroy, handle })
      return handle
    },
    resume: ({ id, signal }) =>
      Promise.resolve().then(() => {
        signal?.throwIfAborted()
        return instances.get(id)?.handle ?? null
      }),
    destroy: ({ id, signal }) =>
      Promise.resolve().then(() => {
        signal?.throwIfAborted()
        instances.get(id)?.destroy()
      }),
  } satisfies SandboxProvider
}

const quickJsRuntime: BrowserWasmRuntime = {
  name: "browser-javascript",
  async load() {
    const { source, base64, modules } = await import("../.generated/browser-javascript-runtime.ts")
    return { source, modules, assets: { wasm: { base64, sha256: BROWSER_JAVASCRIPT_WASM_HASH } } }
  },
}

export function browserJavaScriptSandbox(options?: BrowserRuntimeOptions) {
  return browserWasmSandbox(quickJsRuntime, options)
}

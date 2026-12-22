import { EvalFlags, JSException, QuickJS, type JSValueHandle } from "quickjs-wasi"
import { MODULE_PROXIES } from "../.generated/browser-javascript-modules.ts"
import type { BrowserRuntimeCommand } from "./browser-runtime-worker.ts"
import {
  browserSandboxPath,
  listBrowserWorkspaceFiles,
  readBrowserWorkspaceFile,
  writeBrowserWorkspaceFile,
  type BrowserWorkspace,
  type BrowserResourceLimits,
} from "./browser-runtime-files.ts"

type ExecutionOptions = BrowserResourceLimits &
  Partial<BrowserRuntimeCommand> & {
    code: string
    wasm: WebAssembly.Module
    workspace: BrowserWorkspace
  }

function guestString(value: JSValueHandle | undefined, maximum: number) {
  if (!value?.isString || value.length > maximum) throw new Error("Expected a bounded string")
  return value.toString()
}

const javascriptPrelude = `({readFile, readText, writeFile, writeText, listFiles, loadModule, call, log, encode, decode}) => {
  const { stringify, parse } = JSON;
  const text = value => typeof value === "string" ? value : stringify(value) ?? String(value);
  const print = stream => (...values) => log(stream, values.map(text).join(" ") + "\\n");
  globalThis.TextEncoder = class TextEncoder {
    encode(value = "") { return encode(String(value)); }
  };
  globalThis.TextDecoder = class TextDecoder {
    constructor(label = "utf-8", options = {}) {
      this.decode = (bytes = new Uint8Array(), mode = {}) => {
        if (mode.stream) throw new Error("Streaming decode is unavailable");
        return decode(bytes, String(label), !!options.fatal, !!options.ignoreBOM);
      };
    }
  };
  globalThis.__loadModule = loadModule;
  globalThis.files = {readFile, readText, writeFile, writeText, listFiles: (path = "/workspace") => parse(listFiles(path))};
  globalThis.tools = {call: async (name, input = {}) => parse(await call(name, stringify(input)))};
  globalThis.console = {log: print("stdout"), info: print("stdout"), warn: print("stderr"), error: print("stderr")};
  return value => stringify(value === undefined ? null : value);
}`

/** The worker owns the workspace. Each command gets a fresh VM, like a new sandbox process. */
export async function executeBrowserJavaScript(options: ExecutionOptions) {
  const deadline = Date.now() + options.timeoutMs
  let limit: string | undefined
  let outputCharacters = 0
  let calls = 0
  let acceptingTools = true
  const imports = new Set<string>()
  const pending = new Set<Promise<string>>()
  const unhandled = new Set<number>()
  const { workspace } = options
  let returned: JSValueHandle | undefined
  using vm = await QuickJS.create({
    wasm: options.wasm,
    memoryLimit: options.memoryLimit,
    maxStackSize: options.maxStackSize,
    interruptHandler: () => Boolean(limit) || Date.now() >= deadline,
    onUnhandledRejection: (promise, _reason, handled) => {
      if (handled) unhandled.delete(promise.identity)
      else unhandled.add(promise.identity)
    },
    moduleLoader: {
      load: (name) => {
        if (Object.hasOwn(MODULE_PROXIES, name)) return MODULE_PROXIES[name]!
        throw new Error("Module unavailable")
      },
    },
    wasi: () => ({ fd_write: () => 8 }),
  })
  using host = vm.newObject()
  function bind(name: string, callback: (...args: JSValueHandle[]) => JSValueHandle) {
    using fn = vm.newFunction(name, (...args) => {
      // QuickJS duplicates callback results after return. Release our copy on the next callback.
      if (limit) throw new Error(limit)
      returned?.dispose()
      returned = callback(...args)
      return returned
    })
    vm.setProp(host, name, fn)
  }
  using bufferLength = vm.evalCode(
    "Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get",
  )
  using typedLength = vm.evalCode(
    "Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get",
  )
  const file = (path?: JSValueHandle) => ({ workspace, path: guestString(path, 4096) })
  const writable = (input?: JSValueHandle) => {
    const path = browserSandboxPath(guestString(input, 4096))
    if (path === "/workspace/uploads" || path.startsWith("/workspace/uploads/"))
      throw new Error("Original uploads are read-only. Write a copy elsewhere in /workspace.")
    return { workspace, path }
  }
  const read = (path?: JSValueHandle) => readBrowserWorkspaceFile(file(path))
  try {
    bind("readFile", (path) => vm.newUint8Array(read(path)))
    const decoder = new TextDecoder("utf-8", { fatal: true })
    bind("readText", (path) => vm.newString(decoder.decode(read(path))))
    const fileBytes = (data?: JSValueHandle) => {
      if (!data || (data.className !== "Uint8Array" && !data.isArrayBuffer))
        throw new Error("Provide Uint8Array or ArrayBuffer file contents")
      using length = vm.callFunction(data.isArrayBuffer ? bufferLength : typedLength, data)
      if (length.toNumber() > workspace.maxFileBytes)
        throw new Error("JavaScript file limit exceeded")
      return data.toUint8Array()
    }
    const encode = (value?: JSValueHandle) =>
      new TextEncoder().encode(guestString(value, workspace.maxFileBytes))
    bind("encode", (value) => vm.newUint8Array(encode(value)))
    bind("decode", (data, label, fatal, ignoreBOM) => {
      const codec = new TextDecoder(guestString(label, 64), {
        fatal: fatal.toBoolean(),
        ignoreBOM: ignoreBOM.toBoolean(),
      })
      return vm.newString(codec.decode(fileBytes(data)))
    })
    bind("writeFile", (path, data) => {
      writeBrowserWorkspaceFile({ ...writable(path), bytes: fileBytes(data) })
      return vm.undefined
    })
    bind("writeText", (path, content) => {
      writeBrowserWorkspaceFile({ ...writable(path), bytes: encode(content) })
      return vm.undefined
    })
    bind("listFiles", (path) => vm.newString(JSON.stringify(listBrowserWorkspaceFiles(file(path)))))
    bind("log", (stream, value) => {
      if (value?.isString && outputCharacters + value.length > options.maxOutputCharacters) {
        limit = "JavaScript output limit exceeded"
        throw new Error(limit)
      }
      const text = guestString(value, options.maxOutputCharacters)
      const outputStream = guestString(stream, 6) === "stdout" ? "stdout" : "stderr"
      outputCharacters += text.length
      options.onOutput?.({ stream: outputStream, text })
      return vm.undefined
    })
    const track = (promise: Promise<string>) => {
      const result = promise.finally(() => pending.delete(result))
      pending.add(result)
      return vm.hostToHandle(result)
    }
    bind("loadModule", (input) => {
      const name = guestString(input, 64)
      const id = "loaded:" + name
      if (
        !acceptingTools ||
        !options.loadModule ||
        !Object.hasOwn(MODULE_PROXIES, name) ||
        imports.has(id)
      )
        throw new Error("Module unavailable")
      imports.add(id)
      return track(
        options.loadModule(name).then((source) => {
          const loaded =
            name === "sql.js"
              ? vm.evalBytecode(Uint8Array.from(atob(source), (c) => c.charCodeAt(0)))
              : vm.evalCode(source, id, EvalFlags.TYPE_MODULE)
          loaded.dispose()
          return id
        }),
      )
    })
    bind("call", (name, input) => {
      if (!acceptingTools) throw new Error("Tool calls are unavailable during result serialization")
      const key = guestString(name, 256)
      if (!options.callTool || !options.toolNames?.includes(key))
        throw new Error("The tool is unavailable")
      if (++calls > options.maxToolCalls) {
        limit = "JavaScript tool call limit exceeded"
        throw new Error(limit)
      }
      const data = JSON.parse(guestString(input, 200_000)) as unknown
      if (!data || typeof data !== "object" || Array.isArray(data))
        throw new Error("Tool input must be a JSON object")
      return track(
        options
          .callTool(key, data as Record<string, unknown>)
          .then((value) => JSON.stringify(value)),
      )
    })
    using setup = vm.evalCode(javascriptPrelude)
    using serialize = vm.callFunction(setup, vm.undefined, host)
    using execution = vm.evalCode(`(async () => {\n${options.code}\n})()`, "sandbox.js")
    const settled = vm.resolvePromise(execution)
    void settled.catch(() => undefined)
    vm.executePendingJobs()
    const result = await settled
    while (pending.size) {
      await Promise.allSettled(pending)
      vm.executePendingJobs()
    }
    acceptingTools = false
    if ("error" in result) {
      using error = result.error
      using message = error.getProp("message")
      return {
        success: false,
        error: message.isString ? guestString(message, 8_000) : "JavaScript execution failed",
      }
    }
    using value = result.value
    using encoded = vm.callFunction(serialize, vm.undefined, value)
    const json = guestString(encoded, options.maxResultCharacters)
    vm.executePendingJobs()
    if (limit) return { success: false, error: limit }
    if (unhandled.size) return { success: false, error: "An unhandled tool call or Promise failed" }
    return { success: true, value: JSON.parse(json) as unknown }
  } catch (error) {
    const message =
      error instanceof Error ? error.message.slice(0, 8_000) : "JavaScript execution failed"
    if (Date.now() >= deadline) limit ??= "JavaScript execution timed out"
    if (error instanceof JSException) error.dispose()
    return { success: false, error: limit ?? message }
  } finally {
    // Started tool calls may have changed the host, so settle them before disposing their VM.
    while (pending.size) await Promise.allSettled(pending)
    returned?.dispose()
  }
}

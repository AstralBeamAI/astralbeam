import { executeBrowserJavaScript } from "./browser-javascript-interpreter.ts"
import { registerBrowserRuntimeWorker } from "./browser-runtime-worker.ts"

registerBrowserRuntimeWorker(async ({ assets, limits, workspace }) => {
  const bytes = Uint8Array.from(atob(assets.wasm!), (character) => character.charCodeAt(0))
  const wasm = await WebAssembly.compile(bytes)
  return (command) => executeBrowserJavaScript({ ...limits, workspace, wasm, ...command })
})

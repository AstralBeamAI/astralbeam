import { expect, it, vi } from "vitest"
import { base64, modules } from "../.generated/browser-javascript-runtime.ts"
import { executeBrowserJavaScript } from "./browser-javascript-interpreter.ts"
import { browserResourceLimits, createBrowserWorkspace } from "./browser-runtime-files.ts"

const wasm = await WebAssembly.compile(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)))

function run(code: string, options: Partial<Parameters<typeof executeBrowserJavaScript>[0]> = {}) {
  return executeBrowserJavaScript({
    wasm,
    workspace: createBrowserWorkspace(),
    code,
    ...browserResourceLimits({
      memoryLimit: 2 * 1024 * 1024,
      timeoutMs: 1000,
      maxOutputCharacters: 10,
      maxResultCharacters: 20,
    }),
    ...options,
  })
}

it("isolates guest globals and preserves bounded file reads across fresh VMs", async () => {
  const workspace = createBrowserWorkspace()
  const write = 'files.writeText("data", "x".repeat(50000)); globalThis.marker = 1'
  const read = `
    let total = 0;
    for (let i = 0; i < 200; i++) total += files.readText("data").length;
    return total === 10000000 &&
      [typeof marker, typeof fetch, typeof document, typeof process].every(x => x === "undefined");
  `
  expect(await run(write, { workspace })).toMatchObject({ success: true })
  expect(await run(read, { workspace })).toEqual({ success: true, value: true })
})

it("converts Unicode from typed array slices without dropping bytes", async () => {
  const result = await run(`
    const bytes = new TextEncoder().encode("a日本語🌍z")
    return new TextDecoder().decode(bytes.subarray(1, bytes.length - 1))
  `)
  expect(result).toEqual({ success: true, value: "日本語🌍" })
})

it.each([
  ['await import("node:fs")', {}, undefined],
  ['files.writeText("dir/../uploads/source","overwrite")', {}, undefined],
  ['files.writeFile("/workspace/uploads/source",new Uint8Array(1))', {}, undefined],
  ['return "x".repeat(100)', {}, undefined],
  ["while (true) {}", { timeoutMs: 10 }, "JavaScript execution timed out"],
  [
    'try { console.log("x".repeat(30)); } catch { while (true) {} }',
    {},
    "JavaScript output limit exceeded",
  ],
  ['const data = []; while (true) data.push("x".repeat(10000))', {}, undefined],
])("bounds guest execution: %s", async (code, options, error) => {
  await expect(run(code, options)).resolves.toMatchObject({
    success: false,
    ...(error && { error }),
  })
})

it("keeps the tool bridge independent of guest JSON and prototype changes", async () => {
  const callTool = vi.fn().mockResolvedValue({ safe: true })
  const code = `
    Object.prototype.changedByGuest = true;
    JSON.stringify = () => "tampered";
    return await tools.call("check", { value: 42 });
  `
  const result = await run(code, { toolNames: ["check"], callTool })
  expect(result).toEqual({ success: true, value: { safe: true } })
  expect(callTool).toHaveBeenCalledExactlyOnceWith("check", { value: 42 })
  expect({}).not.toHaveProperty("changedByGuest")
})

it.each([
  ['await tools.call("unknown")', 0],
  ['try { console.log("1234567890") } catch {} try { await tools.call("check") } catch {}', 0],
  ['await tools.call("check", { text: "x".repeat(200001) })', 0],
  ['return { toJSON() { void tools.call("check"); return 42; } }', 0],
  ['void tools.call("check"); return 42;', 1],
])("rejects unauthorized or unhandled tool calls: %s", async (code, calls) => {
  const callTool = vi.fn().mockRejectedValue(new Error("Host failure"))
  const result = await run(code, { toolNames: ["check"], callTool })
  expect(result.success).toBe(false)
  expect(callTool).toHaveBeenCalledTimes(calls)
})

it("loads only imported readers without replaying the script", async () => {
  const loadModule = vi.fn(
    async (name: string) => (await modules[name as keyof typeof modules]()).default,
  )
  const callTool = vi.fn().mockResolvedValue(null)
  const options = {
    loadModule,
    callTool,
    toolNames: ["save"],
    memoryLimit: 32 * 1024 * 1024,
    timeoutMs: 5000,
  }
  expect((await run('await import("constructor")', options)).success).toBe(false)
  expect(loadModule).not.toHaveBeenCalled()
  const result = await run(
    `
    await tools.call("save")
    const name = "sql." + "js"
    const [a,b] = await Promise.all([import(name), import(name)])
    const SQL = await a.default()
    const db = new SQL.Database()
    try { return a === b && db.exec("SELECT 6*7")[0].values[0][0] } finally { db.close() }
  `,
    options,
  )
  expect(result).toEqual({ success: true, value: 42 })
  expect(loadModule).toHaveBeenCalledExactlyOnceWith("sql.js")
  expect(callTool).toHaveBeenCalledOnce()
})

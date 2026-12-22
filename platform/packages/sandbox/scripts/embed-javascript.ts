/// <reference types="bun" />
import { CompileFlags, EvalFlags, QuickJS } from "quickjs-wasi"
import { rename, watch } from "node:fs/promises"
import { BROWSER_JAVASCRIPT_ASSET_HASHES } from "../browser/browser-javascript-assets.ts"

const root = `${import.meta.dir}/..`
const generated = `${root}/.generated`
const guestModules = {
  xlsx: "xlsx",
  fflate: "fflate",
  "@xmldom/xmldom": "xmldom",
  hyparquet: "parquet",
  "sql.js": "sqlite",
}
const quickjs = `${root}/node_modules/quickjs-wasi`
const binary = await Bun.file(`${quickjs}/quickjs.wasm`).bytes()
for (const [name, hash] of Object.entries(BROWSER_JAVASCRIPT_ASSET_HASHES)) {
  const bytes = name === "quickjs.wasm" ? binary : await Bun.file(`${quickjs}/${name}`).bytes()
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== hash)
    throw new Error(`JavaScript runtime integrity check failed: ${name}`)
}
const notice = `QuickJS-NG 0.18.0
Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé
${await Bun.file(`${quickjs}/LICENSE`).text()}`

async function guestSource(name: string, entry: string) {
  const dir = `${root}/node_modules/${name}`
  const { version } = (await Bun.file(`${dir}/package.json`).json()) as { version: string }
  const license = `/*! ${name} ${version}\n${await Bun.file(`${dir}/LICENSE`).text()} */\n`
  // QuickJS resolves synchronously. The proxy awaits a bundled library on first import.
  const load = `(await import(await globalThis.__loadModule("${name}")))`
  const file = `library-${entry}`
  if (entry === "sqlite") {
    // Switch to the WASM build when QuickJS supports nested WebAssembly.
    // https://github.com/sql-js/sql.js/issues/635
    const asm = await Bun.file(new URL(import.meta.resolve("sql.js/dist/sql-asm.js"))).text()
    const source = `let module; const {log,error}=globalThis.console, console={log,error};
      const performance={now:()=>Date.now()};\n${asm}\nexport default initSqlJs;`
    // Parsing the deeply nested SQLite source exhausts WebKit's worker stack.
    using vm = await QuickJS.create({ wasm: binary })
    const bytes = vm.compile(
      source,
      `loaded:${name}`,
      EvalFlags.TYPE_MODULE,
      CompileFlags.STRIP_SOURCE | CompileFlags.STRIP_DEBUG,
    )
    await writeGenerated(file, `${license}export default "${bytes.toBase64()}"\n`)
    return [name, `export default ${load}.default`] as const
  }
  const source = await bundle(`guest-${entry}`, "esm")
  const names = new Bun.Transpiler({ loader: "js" }).scan(source).exports
  await writeGenerated(file, `export default ${JSON.stringify(license + source)}\n`)
  return [name, `export const {${names.join(",")}} = ${load}`] as const
}

async function bundle(entry: string, format: "esm" | "iife") {
  const { outputs } = await Bun.build({
    entrypoints: [`${root}/browser/browser-javascript-${entry}.ts`],
    target: "browser",
    format,
    minify: true,
    // QuickJS registers disposable handles at module load. Older WebKit workers lack this symbol.
    banner: format === "iife" ? 'Symbol.dispose ??= Symbol("Symbol.dispose");' : "",
    define: { process: "undefined" },
  })
  return outputs[0]!.text()
}

async function writeGenerated(name: string, source: string) {
  const path = `${generated}/browser-javascript-${name}.ts`
  const file = Bun.file(path)
  if ((await file.exists()) && (await file.text()) === source) return
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  await Bun.write(temporary, source)
  await rename(temporary, path)
}

async function embedJavaScript() {
  const modules = await Promise.all(
    Object.entries(guestModules).map(([name, entry]) => guestSource(name, entry)),
  )
  await writeGenerated(
    "modules",
    `export const MODULE_PROXIES: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(modules))}\n`,
  )
  const loaders = Object.entries(guestModules).map(
    ([name, entry]) => `"${name}":()=>import("./browser-javascript-library-${entry}.ts")`,
  )
  const worker = `/*\n${notice}\n*/\n${await bundle("worker", "iife")}`
  await writeGenerated(
    "runtime",
    `export const source: string = ${JSON.stringify(worker)}\n` +
      `export const base64: string = ${JSON.stringify(binary.toBase64())}\n` +
      `export const modules = {${loaders.join(",")}}\n`,
  )
}

await embedJavaScript()
if (Bun.argv.includes("--watch"))
  for await (const { filename } of watch(`${root}/browser`))
    if (filename?.endsWith(".ts") && !filename.endsWith(".test.ts")) await embedJavaScript()

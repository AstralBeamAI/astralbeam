/// <reference types="bun" />
import { rename, watch } from "node:fs/promises"
import { BROWSER_JAVASCRIPT_ASSET_HASHES } from "../browser/browser-javascript-assets.ts"

const root = `${import.meta.dir}/..`
const generated = `${root}/.generated`
const guestModules = { xlsx: "xlsx", fflate: "fflate", "@xmldom/xmldom": "xmldom" }
const quickjs = `${root}/node_modules/quickjs-wasi`
const binary = await Bun.file(`${quickjs}/quickjs.wasm`).bytes()
for (const [name, hash] of Object.entries(BROWSER_JAVASCRIPT_ASSET_HASHES)) {
  const bytes = name === "quickjs.wasm" ? binary : await Bun.file(`${quickjs}/${name}`).bytes()
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== hash)
    throw new Error(`JavaScript runtime integrity check failed: ${name}`)
}
const notices = [
  `QuickJS-NG 0.18.0
Copyright (c) 2017-2026 Fabrice Bellard
Copyright (c) 2017-2024 Charlie Gordon
Copyright (c) 2023-2026 Ben Noordhuis
Copyright (c) 2023-2026 Saúl Ibarra Corretgé
${await Bun.file(`${quickjs}/LICENSE`).text()}`,
]
for (const name of Object.keys(guestModules)) {
  const dir = `${root}/node_modules/${name}`
  const { version } = (await Bun.file(`${dir}/package.json`).json()) as { version: string }
  notices.push(`${name} ${version}\n${await Bun.file(`${dir}/LICENSE`).text()}`)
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
    Object.entries(guestModules).map(
      async ([name, entry]) => [name, await bundle(`guest-${entry}`, "esm")] as const,
    ),
  )
  await writeGenerated(
    "modules",
    `export const BROWSER_JAVASCRIPT_MODULE_SOURCES: Readonly<Record<string, string>> = ${JSON.stringify(Object.fromEntries(modules))}\n`,
  )
  const worker = `/*\n${notices.join("\n")}\n*/\n${await bundle("worker", "iife")}`
  await writeGenerated(
    "runtime",
    `export const source: string = ${JSON.stringify(worker)}\n` +
      `export const base64: string = ${JSON.stringify(binary.toBase64())}\n`,
  )
}

await embedJavaScript()
if (Bun.argv.includes("--watch"))
  for await (const { filename } of watch(`${root}/browser`))
    if (filename?.endsWith(".ts") && !filename.endsWith(".test.ts")) await embedJavaScript()

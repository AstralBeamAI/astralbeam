// Reviewed quickjs-wasi release 09aa987aa1431b65dc03aaaf0e34ec27f6bbe453, QuickJS-NG 0.18.0.
// https://github.com/vercel-labs/quickjs-wasi/releases/tag/quickjs-wasi%403.10.0
export const BROWSER_JAVASCRIPT_ASSET_HASHES = {
  LICENSE: "f7735da3b2531ddf451937117343cfadb853fd8054b499e7a70695dc57ffd184",
  "quickjs.wasm": "5444a33a3abf9aadf00fe54ee345911aef39bce9fa2abf5b272ba4154eee17a4",
  "dist/index.js": "592522c4cb439866b9c65eb41ed082911d7c6e4b4d06397395bc9ea8e0917d7f",
  "dist/version.js": "cb63b9e02711fe6b49b2be461af931e17e46b100c7d7923e9b50a7dab7e1edbd",
  "dist/wasi-shim.js": "79af15cf5158d181d11021158abb22541fd6d35beca569652317859819960eac",
  "dist/extensions.js": "9662299693f6ddd8d56d6e2f91b4bd2202e2cfebe06e834bf9a2b16fa15c4e08",
} as const

export const BROWSER_JAVASCRIPT_WASM_HASH = BROWSER_JAVASCRIPT_ASSET_HASHES["quickjs.wasm"]

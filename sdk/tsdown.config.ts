import { defineConfig } from "tsdown"

// Two ordered passes handle React in opposite ways: pass 1 bundles it into the widget chunk so
// the widget owns its copy, pass 2 leaves it external so the wrapper's hooks bind to the host's.
const reactPackages = /^react(-dom)?(\/|$)/
const selfPackage = /^@astralbeam\/sdk(\/|$)/

// Identical output settings let both entries share one lazy runtime chunk.
const shared = { platform: "browser", minify: true, dts: { tsc: { eager: true } } } as const

export default defineConfig([
  {
    // Pass 1: bundles React into the lazily imported widget chunk.
    entry: { client: "src/client/index.ts" },
    ...shared,
    deps: { alwaysBundle: [reactPackages] },
    // React's published files branch on process.env.NODE_ENV, which browsers do not define.
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
  },
  {
    // Pass 2: keeps React and the self-reference to pass 1's client entry external.
    entry: {
      api: "src/api/index.ts",
      server: "src/server/index.ts",
      react: "src/react/index.tsx",
      core: "src/core/index.ts",
    },
    ...shared,
    deps: { neverBundle: [reactPackages, selfPackage] },
    // Pass 1 already cleaned dist; cleaning again would delete its output.
    clean: false,
  },
])

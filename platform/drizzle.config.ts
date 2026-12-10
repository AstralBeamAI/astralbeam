import { defineConfig } from "drizzle-kit"

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./src/db/migrations",
  schemaFilter: ["public"],
  // Effect initializes and migrates its own tables. Exclude them from Drizzle pull introspection.
  // https://effect.website/docs/v4/api/effect/cluster/SqlMessageStorage/
  tablesFilter: ["!effect_*"],
})

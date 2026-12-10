import { join } from "node:path"
import process from "node:process"

import { layer, PgClient } from "@effect/sql-pg/PgClient"
import { Effect, Redacted } from "effect"
import { loadEnv } from "vite"

const databaseUrl =
  process.env.DATABASE_URL ?? loadEnv("development", join(import.meta.dir, ".."), "").DATABASE_URL
if (!databaseUrl) throw new Error("DATABASE_URL is required")
const url = new URL(databaseUrl)
const database = url.pathname.slice(1)
url.pathname = "/postgres"

await Effect.runPromise(
  Effect.gen(function* () {
    const sql = yield* PgClient
    yield* sql`DROP DATABASE IF EXISTS ${sql(database)} WITH (FORCE)`
    yield* sql`CREATE DATABASE ${sql(database)}`
  }).pipe(Effect.provide(layer({ url: Redacted.make(url.href) }))),
)

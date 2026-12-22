import assert from "node:assert/strict"
import { existsSync, rmSync } from "node:fs"
import { mkdtemp, readdir } from "node:fs/promises"
import { availableParallelism, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process, { env as processEnvironment, platform } from "node:process"
import { setTimeout as delay } from "node:timers/promises"
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib"

import { Client } from "pg"

import packageJson from "../package.json" with { type: "json" }

const BINARY_CHECK_START_TIMEOUT_MS = 20_000
const BINARY_CHECK_FETCH_TIMEOUT_MS = 2_000
async function runBinaryCheckCommand(
  binaryPath: string,
  args: readonly string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; timeout?: number } = {},
) {
  const child = Bun.spawn([binaryPath, ...args], { ...options, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`Binary command failed (${code}): ${stderr}`)
  return { stdout }
}

async function reserveBinaryCheckPort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = server.port!
  await server.stop(true)
  return port
}

async function fetchBinaryCheckResponse(url: URL, options?: BunFetchRequestInit) {
  const deadline = Date.now() + BINARY_CHECK_START_TIMEOUT_MS
  let lastError: unknown

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(BINARY_CHECK_FETCH_TIMEOUT_MS),
      })
      if (response.ok) return response
      await response.body?.cancel()
      lastError = new Error(`${url.pathname} returned HTTP ${response.status}`)
    } catch (error) {
      lastError = error
    }
    await delay(100)
  }

  throw new Error(`Binary did not serve ${url.pathname} within 20 seconds`, {
    cause: lastError,
  })
}

async function checkBinaryAssetCompression(url: URL) {
  let identity: Buffer | undefined
  for (const [acceptEncoding, encoding, decode] of [
    ["identity", null, null],
    ["gzip, deflate, br, zstd", "br", brotliDecompressSync],
    ["br;q=1, identity;q=0", "br", brotliDecompressSync],
    ["br;q=0.5, gzip;q=1", "gzip", gunzipSync],
    ["br;q=0, zstd;q=1, identity;q=0", "zstd", zstdDecompressSync],
    ["br;q=0.5, identity;q=1", null, null],
    ["*;q=0, identity;q=1", null, null],
    ["*;q=1, br;q=0, gzip;q=0, identity;q=0", "zstd", zstdDecompressSync],
  ] as const) {
    const response = await fetchBinaryCheckResponse(url, {
      headers: { "Accept-Encoding": acceptEncoding },
      decompress: false,
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    if (
      url.pathname.startsWith("/assets/") &&
      response.headers.get("cache-control") !== "public, max-age=31536000, immutable"
    ) {
      throw new Error(`Binary did not preserve immutable asset caching for ${url.pathname}`)
    }
    if (
      response.headers.get("content-encoding") !== encoding ||
      !response.headers
        .get("vary")
        ?.toLowerCase()
        .split(",")
        .some((value) => value.trim() === "accept-encoding")
    ) {
      throw new Error(
        `Binary served incorrect compression headers for ${url.pathname} (${acceptEncoding})`,
      )
    }
    if (identity === undefined) {
      identity = bytes
    } else if (
      !(decode ? decode(bytes) : bytes).equals(identity) ||
      (encoding !== null && bytes.length >= identity.length)
    ) {
      throw new Error(
        `Binary served invalid compressed bytes for ${url.pathname} (${acceptEncoding})`,
      )
    }
  }
  for (const acceptEncoding of ["br;q=0, gzip;q=0, zstd;q=0, identity;q=0", "*;q=0"]) {
    const response = await fetch(url, {
      headers: { "Accept-Encoding": acceptEncoding },
      signal: AbortSignal.timeout(BINARY_CHECK_FETCH_TIMEOUT_MS),
    })
    await response.body?.cancel()
    if (response.status !== 406) {
      throw new Error(`Binary ignored rejected encodings for ${url.pathname} (${acceptEncoding})`)
    }
  }
}

async function checkBinaryDocsDiscovery(baseUrl: URL) {
  const sitemap = await fetchBinaryCheckResponse(new URL("/docs/sitemap.xml", baseUrl))
  const titles = new Set<string>()
  for (const [, location] of (await sitemap.text()).matchAll(/<loc>([^<]+)<\/loc>/gu)) {
    const url = new URL(new URL(location!).pathname, baseUrl)
    const response = await fetchBinaryCheckResponse(url)
    const html = await response.text()
    const title = /<title>([^<]+)<\/title>/u.exec(html)?.[1]
    if (!title || titles.has(title) || !/<meta name="description" content="[^"]+"/u.test(html)) {
      throw new Error(`Docs metadata is missing or duplicated at ${url.pathname}`)
    }
    titles.add(title)
    if (response.headers.get("link") !== `<${url.href}>; rel="canonical"`) {
      throw new Error(`Docs canonical does not match the running deployment at ${url.pathname}`)
    }
  }
  if (titles.size === 0) throw new Error("Docs sitemap did not contain any pages")

  for (const path of ["/docs", "/docs/sdk/getting-started"]) {
    const canonical = new URL(path, baseUrl)
    for (const suffix of ["/", "?utm_source=check", ".md", "/index.html"]) {
      const response = await fetchBinaryCheckResponse(new URL(`${canonical.href}${suffix}`))
      await response.body?.cancel()
      if (response.headers.get("link") !== `<${canonical.href}>; rel="canonical"`) {
        throw new Error(`Docs variant ${path}${suffix} did not identify its HTML canonical`)
      }
    }
  }
}

async function stopBinaryCheckProcess(binaryProcess: Bun.Subprocess) {
  if (binaryProcess.exitCode !== null || binaryProcess.signalCode !== null) {
    throw new Error("Binary exited before completing its smoke check")
  }
  binaryProcess.kill("SIGTERM")
  const stopped = await Promise.race([
    binaryProcess.exited.then(() => true),
    delay(15_000, false, { ref: false }),
  ])
  if (stopped) {
    if (binaryProcess.exitCode !== 0) {
      throw new Error("Binary did not exit cleanly after SIGTERM")
    }
    return
  }
  binaryProcess.kill("SIGKILL")
  await binaryProcess.exited
  throw new Error("Binary did not exit within 15 seconds of SIGTERM")
}

async function waitForBinaryWorkers(url: URL, predicate: () => boolean, message: string) {
  const deadline = Date.now() + BINARY_CHECK_START_TIMEOUT_MS
  while (Date.now() < deadline) {
    const response = await fetchBinaryCheckResponse(url, { headers: { Connection: "close" } })
    await response.body?.cancel()
    if (predicate()) return
    await delay(100)
  }
  throw new Error(message)
}

async function checkEmbeddedPostgresBinary(options: {
  binaryPath: string
  temporaryDirectory: string
}) {
  const directory = await mkdtemp(join(options.temporaryDirectory, "embedded-"))
  const environment: NodeJS.ProcessEnv = {
    ...processEnvironment,
    HOME: directory,
    USERPROFILE: directory,
    ASTRALBEAM_DATA_DIR: directory,
    HOST: "127.0.0.1",
    DATABASE_URL: undefined,
    DATABASE_ENCRYPTION_KEY: undefined,
    WORKERS: "1",
    MICROSANDBOX_DISABLED: undefined,
    DOCKERSANDBOX_DISABLED: undefined,
    LOCAL_SANDBOX_IMAGE: undefined,
    DEFAULT_BROWSER_SANDBOX: undefined,
    NODE_ENV: "production",
  }
  const commandOptions = { cwd: directory, env: environment, timeout: 45_000 }
  await assert.rejects(
    runBinaryCheckCommand(options.binaryPath, ["migrate", "--dry-run"], commandOptions),
    /DATABASE_URL.*not set/,
  )
  assert.equal(existsSync(join(directory, "embedded-postgres.json")), false)
  await runBinaryCheckCommand(options.binaryPath, ["bootstrap", "--standalone"], {
    ...commandOptions,
    timeout: 180_000,
  })
  const environmentPath = join(directory, ".env")
  let bootstrapEnvironment = await Bun.file(environmentPath).text()
  assert.match(bootstrapEnvironment, /^DEFAULT_BROWSER_SANDBOX=true$/m)
  assert.doesNotMatch(bootstrapEnvironment, /^MICROSANDBOX_DISABLED=/m)
  assert.match(bootstrapEnvironment, /^DOCKERSANDBOX_DISABLED=true$/m)
  assert.ok(
    bootstrapEnvironment
      .split("\n")
      .includes("LOCAL_SANDBOX_IMAGE=ghcr.io/astralbeamai/sandbox:latest"),
  )
  bootstrapEnvironment = bootstrapEnvironment.replace(
    "DEFAULT_BROWSER_SANDBOX=true",
    "DEFAULT_BROWSER_SANDBOX=false",
  )
  await Bun.write(environmentPath, bootstrapEnvironment)
  await runBinaryCheckCommand(options.binaryPath, ["bootstrap", "--standalone"], commandOptions)
  assert.equal(await Bun.file(environmentPath).text(), bootstrapEnvironment)
  assert.match(bootstrapEnvironment, /^DATABASE_URL=embedded$/m)
  if (platform !== "win32")
    assert.equal((await Bun.file(environmentPath).stat()).mode & 0o777, 0o600)
  // Warm starts must work without reaching the runtime download servers.
  environment.HTTPS_PROXY = "http://127.0.0.1:1"
  environment.HTTP_PROXY = "http://127.0.0.1:1"
  environment.NO_PROXY = "127.0.0.1,localhost,::1"
  const credentialsPath = join(directory, "embedded-postgres.json")
  const originalCredentials = await Bun.file(credentialsPath).text()
  const { password } = JSON.parse(originalCredentials) as { password: string }
  if (platform !== "win32")
    assert.equal((await Bun.file(credentialsPath).stat()).mode & 0o777, 0o600)
  const baseUrl = new URL(`http://127.0.0.1:${await reserveBinaryCheckPort()}`)
  const pidFile = join(directory, "postgres", "postmaster.pid")
  for (const signal of ["SIGKILL", "SIGTERM"] as const) {
    const child = Bun.spawn([options.binaryPath], {
      cwd: directory,
      env: { ...environment, PORT: baseUrl.port, APP_BASE_URL: baseUrl.href },
      stdio: ["ignore", "ignore", "inherit"],
    })
    let client: Client | undefined
    try {
      await (await fetchBinaryCheckResponse(new URL("/api/status", baseUrl))).body?.cancel()
      client = new Client({
        host: "127.0.0.1",
        port: Number((await Bun.file(pidFile).text()).split("\n")[3]),
        user: "astralbeam",
        password,
        database: "astralbeam",
        connectionTimeoutMillis: 1_000,
      })
      await client.connect()
      if (signal === "SIGKILL") {
        await client.query(
          "create table embedded_persistence_test (value text); insert into embedded_persistence_test values ('retained')",
        )
      }
      assert.equal(
        (await client.query<{ value: string }>("select value from embedded_persistence_test"))
          .rows[0]?.value,
        "retained",
      )
    } finally {
      await client?.end()
      if (signal === "SIGTERM") await stopBinaryCheckProcess(child)
      else {
        child.kill(signal)
        await child.exited
      }
    }
    for (let attempt = 0; existsSync(pidFile) && attempt < 100; attempt++) await delay(100)
    assert.equal(existsSync(pidFile), false, "Owned PostgreSQL did not stop with the executable")
  }
  assert.equal(await Bun.file(credentialsPath).text(), originalCredentials)
  await Bun.write(environmentPath, bootstrapEnvironment.replace(/^DATABASE_URL=embedded$/m, ""))
  await assert.rejects(
    runBinaryCheckCommand(options.binaryPath, ["migrate", "--dry-run"], commandOptions),
    /DATABASE_URL.*not set/,
  )
  environment.DATABASE_URL = "embedded"
  await runBinaryCheckCommand(options.binaryPath, ["migrate", "--dry-run"], {
    ...commandOptions,
  })
  rmSync(credentialsPath)
  await assert.rejects(
    runBinaryCheckCommand(options.binaryPath, ["migrate", "--dry-run"], commandOptions),
    /Restore the missing database credentials/,
  )
  assert.equal(existsSync(credentialsPath), false)
  assert.equal(existsSync(join(directory, "postgres", "PG_VERSION")), true)
  const externalDirectory = join(directory, "external")
  await assert.rejects(
    runBinaryCheckCommand(options.binaryPath, ["migrate", "--dry-run"], {
      ...commandOptions,
      env: {
        ...environment,
        ASTRALBEAM_DATA_DIR: externalDirectory,
        DATABASE_URL: "postgres://127.0.0.1:1/external_test",
      },
    }),
  )
  assert.equal(existsSync(externalDirectory), false)
  console.log("Embedded PostgreSQL lifecycle and external precedence passed")
}

async function runBinaryCheck() {
  const platformDirectory = dirname(import.meta.dir)
  const binaryPath = join(platformDirectory, ".output", "astralbeam-platform")
  const binarySizeMiB = Bun.file(binaryPath).size / 1024 / 1024
  for (const args of [["version"], ["--version"]]) {
    const { stdout } = await runBinaryCheckCommand(binaryPath, args)
    const expected = `astralbeam-platform ${packageJson.version} (`
    if (!stdout.startsWith(expected)) {
      throw new Error(
        `\`${args.join(" ")}\` printed ${stdout.trim()}, expected ${expected}<target>)`,
      )
    }
  }
  const { stdout: help } = await runBinaryCheckCommand(binaryPath, ["--help"])
  if (!/^ {2}migrate \[options\]/m.test(help)) throw new Error("--help did not list migrate")
  if (!/^ {2}upgrade \[options\] \[version\]/m.test(help)) {
    throw new Error("--help did not list upgrade")
  }

  // CI provisions an empty database here. The release job builds without one.
  const migrateDatabaseUrl = processEnvironment.BINARY_CHECK_DATABASE_URL
  if (migrateDatabaseUrl) {
    const migrationNames = (
      await readdir(join(platformDirectory, "src", "db", "migrations"))
    ).sort()
    const { stdout: dryRun } = await runBinaryCheckCommand(binaryPath, ["migrate", "--dry-run"], {
      env: { ...processEnvironment, DATABASE_URL: migrateDatabaseUrl },
    })
    const pendingNames = dryRun
      .trim()
      .split("\n")
      .slice(1)
      .map((line) => line.trim())
    if (pendingNames.join() !== migrationNames.join()) {
      throw new Error(`\`migrate --dry-run\` did not list every embedded migration:\n${dryRun}`)
    }
    const client = new Client({ connectionString: migrateDatabaseUrl })
    await client.connect()
    try {
      const { rows } = await client.query<{ tables: number }>(
        "select count(*)::int as tables from pg_tables where schemaname not in ('pg_catalog', 'information_schema')",
      )
      if (rows[0]?.tables !== 0) throw new Error("`migrate --dry-run` left tables behind")
    } finally {
      await client.end()
    }
  }

  const publicAssetsDirectory = join(platformDirectory, ".output", "public", "assets")
  const assetNames = await readdir(publicAssetsDirectory)
  const stylesheetName = assetNames.find((name) => name.endsWith(".css"))
  const scriptName = assetNames.find((name) => name.endsWith(".js.br"))?.slice(0, -3)
  if (!stylesheetName || !scriptName)
    throw new Error("Build output did not contain CSS and JavaScript")

  const temporaryDirectory = await mkdtemp(join(tmpdir(), "astralbeam-binary-check-"))
  process.once("exit", () => rmSync(temporaryDirectory, { recursive: true, force: true }))
  const unreachableDatabaseUrl = "postgres://localhost:1/binary_check_test"
  const binaryEnvironment: Record<string, string | undefined> = {
    ...processEnvironment,
    HOME: temporaryDirectory,
    USERPROFILE: temporaryDirectory,
    HOST: "127.0.0.1",
    NODE_ENV: "production",
    DATABASE_URL: unreachableDatabaseUrl,
    DATABASE_ENCRYPTION_KEY: undefined,
    WORKERS: undefined,
    // Serving and migration checks run before this release's sandbox image is published.
    DOCKERSANDBOX_DISABLED: "true",
    MICROSANDBOX_DISABLED: "true",
  }
  function checkBinaryFailure(
    args: readonly string[],
    environment: Record<string, string | undefined>,
    expectedError = "DATABASE_ENCRYPTION_KEY must",
  ) {
    const rejected = Bun.spawnSync([binaryPath, ...args], {
      cwd: temporaryDirectory,
      env: { ...binaryEnvironment, ...environment },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5_000,
      killSignal: "SIGKILL",
    })
    if (rejected.exitCode !== 1 || !rejected.stderr.toString().includes(expectedError)) {
      throw new Error(`Binary ${args[0] ?? "start"} did not reject ${expectedError}`)
    }
  }
  const environmentFile = join(temporaryDirectory, ".env.local")
  for (const value of [undefined, ""]) {
    checkBinaryFailure([], { DATABASE_ENCRYPTION_KEY: value })
    for (const command of ["migrate", "bootstrap"]) {
      checkBinaryFailure([command], { DATABASE_URL: value }, "DATABASE_URL")
    }
  }
  await Bun.write(
    join(temporaryDirectory, ".env.development.local"),
    `DATABASE_URL=${unreachableDatabaseUrl}\n`,
  )
  checkBinaryFailure(["bootstrap"], {
    DATABASE_URL: undefined,
    DATABASE_ENCRYPTION_KEY: "invalid",
    NODE_ENV: "development",
  })
  const port = await reserveBinaryCheckPort()
  const baseUrl = new URL(`http://127.0.0.1:${port}`)
  await Bun.write(join(temporaryDirectory, ".env"), "PORT=1\n")
  const environmentContents = `PORT=${port}\nAPP_BASE_URL=https://dotenv.invalid\nCI=true\nTEST=true\n`
  await Bun.write(environmentFile, environmentContents)
  const launchOptions = {
    cwd: temporaryDirectory,
    env: {
      ...binaryEnvironment,
      APP_BASE_URL: baseUrl.href,
      DATABASE_URL: migrateDatabaseUrl ?? processEnvironment.DATABASE_URL,
      DATABASE_ENCRYPTION_KEY: migrateDatabaseUrl
        ? undefined
        : processEnvironment.DATABASE_ENCRYPTION_KEY,
      PORT: undefined,
    },
  }
  if (migrateDatabaseUrl) {
    await runBinaryCheckCommand(binaryPath, ["bootstrap"], {
      ...launchOptions,
      timeout: BINARY_CHECK_START_TIMEOUT_MS,
    })
  }
  const binaryProcess = Bun.spawn([binaryPath], {
    ...launchOptions,
    stdio: ["ignore", "pipe", "pipe"],
  })
  const output = { stdout: "", stderr: "" }
  const outputClosed = Promise.all(
    (["stdout", "stderr"] as const).map(async (stream) => {
      for await (const chunk of binaryProcess[stream]) {
        output[stream] += Buffer.from(chunk).toString()
        process[stream].write(chunk)
      }
    }),
  )
  const workerStarts = () => [...output.stderr.matchAll(/Started worker (\d+) \(PID (\d+)\)/gu)]
  const servingWorkers = () =>
    new Set(
      [...output.stdout.matchAll(/"message":"HTTP response ready".*?"process.pid":(\d+)/gu)].map(
        (match) => Number(match[1]),
      ),
    )
  const expectedWorkers = platform === "linux" ? availableParallelism() : 1

  try {
    for (const path of [
      `/assets/${stylesheetName}`,
      `/assets/${scriptName}`,
      "/docs/sdk/getting-started",
      "/api/openapi.json",
    ]) {
      await checkBinaryAssetCompression(new URL(path, baseUrl))
    }
    if (migrateDatabaseUrl) {
      const savedEnvironment = Bun.file(join(temporaryDirectory, ".env"))
      const environment = await savedEnvironment.text()
      if (
        !environment.startsWith("PORT=1\n") ||
        (await Bun.file(environmentFile).text()) !== environmentContents ||
        !/^DATABASE_ENCRYPTION_KEY=\S{32,}$/m.test(environment) ||
        (platform !== "win32" && ((await savedEnvironment.stat()).mode & 0o777) !== 0o600)
      ) {
        throw new Error("Bootstrap did not preserve the environment and securely save its key")
      }
      const status = await fetchBinaryCheckResponse(new URL("/api/status", baseUrl))
      await status.body?.cancel()
    }

    const docsUrl = new URL("/docs/sdk/getting-started", baseUrl)
    const openapi = await fetchBinaryCheckResponse(new URL("/api/openapi.json", baseUrl))
    const specification = (await openapi.json()) as { paths: Record<string, unknown> }
    if (
      openapi.headers.get("access-control-allow-origin") !== "*" ||
      openapi.headers.get("cache-control") !== "public, max-age=300, must-revalidate" ||
      !openapi.headers.get("etag") ||
      !specification.paths["/api/v1/tenants"]
    ) {
      throw new Error("Binary did not serve the canonical OpenAPI asset with cache/CORS headers")
    }
    const docs = await fetchBinaryCheckResponse(docsUrl)
    const etag = docs.headers.get("etag")
    await docs.body?.cancel()
    if (
      !etag ||
      docs.headers.get("cache-control") !== "public, no-cache" ||
      docs.headers.get("x-content-type-options") !== "nosniff" ||
      docs.headers.get("content-security-policy") !== "frame-ancestors 'none'"
    ) {
      throw new Error("Binary did not serve docs with cache and security headers")
    }
    const cached = await fetch(docsUrl, { headers: { "If-None-Match": etag } })
    if (cached.status !== 304 || cached.headers.get("cache-control") !== "public, no-cache") {
      throw new Error("Binary did not revalidate unchanged docs")
    }
    const missingAsset = await fetch(new URL("/assets/missing.js", baseUrl), {
      redirect: "manual",
    })
    await missingAsset.body?.cancel()
    if (
      missingAsset.status !== 404 ||
      !missingAsset.headers
        .get("cache-control")
        ?.split(",")
        .some((value) => value.trim() === "no-store")
    ) {
      throw new Error("Binary did not return a 404 with no-store for a missing asset")
    }
    await checkBinaryDocsDiscovery(baseUrl)
    if (expectedWorkers > 1) {
      await waitForBinaryWorkers(
        docsUrl,
        () => workerStarts().length === expectedWorkers && servingWorkers().size > 1,
        "Binary did not start the expected workers and distribute HTTP traffic",
      )
      const killed = workerStarts()[0]!
      process.kill(Number(killed[2]), "SIGKILL")
      await waitForBinaryWorkers(
        docsUrl,
        () =>
          workerStarts().some(
            (match) =>
              match[1] === killed[1] &&
              match[2] !== killed[2] &&
              servingWorkers().has(Number(match[2])),
          ),
        "Replacement worker did not serve HTTP traffic",
      )
    }
  } finally {
    await stopBinaryCheckProcess(binaryProcess)
    await outputClosed
  }
  for (const worker of workerStarts()) {
    try {
      process.kill(Number(worker[2]), 0)
    } catch {
      continue
    }
    throw new Error("Binary left a worker running after shutdown")
  }
  console.log(`Binary smoke check passed (${binarySizeMiB.toFixed(1)} MiB)`)
}

const embeddedTemporaryDirectory = await mkdtemp(join(tmpdir(), "astralbeam-embedded-check-"))
try {
  const results = await Promise.allSettled([
    runBinaryCheck(),
    checkEmbeddedPostgresBinary({
      binaryPath: join(dirname(import.meta.dir), ".output", "astralbeam-platform"),
      temporaryDirectory: embeddedTemporaryDirectory,
    }),
  ])
  for (const result of results) {
    if (result.status === "rejected") throw result.reason
  }
} finally {
  rmSync(embeddedTemporaryDirectory, { recursive: true, force: true })
}

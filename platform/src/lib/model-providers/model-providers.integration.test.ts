import { SecureRandom } from "effect/crypto"
import { and, eq, sql } from "drizzle-orm"
import { Deferred, Effect, Fiber } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest"

const modelProviderIntegration = vi.hoisted(() => {
  const configured = globalThis.process.env.DATABASE_URL
  const url = configured === "postgres://test:test@127.0.0.1:5432/test" ? undefined : configured
  if (url) {
    const parsed = new URL(url)
    if (parsed.hostname !== "127.0.0.1" || !parsed.pathname.endsWith("_test"))
      throw new Error("Use a disposable loopback database ending in _test")
  }
  return { url }
})

import { Database, getAuthDatabase } from "@/db/database"
import {
  agent,
  agentModel,
  configTable,
  modelProvider,
  providerModel,
  organization,
  organizationConfiguration,
} from "@/db/schema"
import { Agents } from "@/lib/agents/agents.server"
import { Config } from "@/lib/config/config"
import { formatAgentId } from "@/lib/agents/schemas"
import { runAppEffect } from "@/lib/runtime/app-effect.server"
import {
  catalogModelConfiguration,
  modelPriceCatalogProviderIds,
  readModelPriceCatalog,
  writeModelPriceCatalog,
} from "./pricing-catalog.server.ts"
import type { ModelConfiguration } from "./schemas.ts"
import modelPriceCatalogRefresh from "../workflows/model-price-catalog-refresh.ts"
import { ModelProviders, type SaveModelProviderInput } from "./model-providers.server.ts"

const modelTestConfiguration: ModelConfiguration = {
  currency: "USD",
  pricingSource: { kind: "manual" },
  prices: { inputPerMillion: "2", outputPerMillion: "8" },
  contextTiers: [],
  maxInputTokens: 128_000,
  contextWindowTokens: null,
  maxOutputTokens: 8192,
  outputCap: 4096,
}

const modelIntegrationKey = `sk-${"x".repeat(32)}`

function saveIntegrationProvider(
  organizationId: string,
  fields: Partial<SaveModelProviderInput> = {},
) {
  return Effect.flatMap(ModelProviders, (providers) =>
    providers.save({
      organizationId,
      id: null,
      lockVersion: null,
      name: "Production",
      providerType: "openai",
      api: "responses",
      baseUrl: "https://api.openai.com/v1",
      apiKey: modelIntegrationKey,
      models: [
        {
          modelId: "same-model",
          configuration: modelTestConfiguration,
          name: "Shared model name",
        },
      ],
      ...fields,
    }),
  )
}

function refreshIntegrationCatalog(response: Response) {
  return runAppEffect(
    modelPriceCatalogRefresh.pipe(
      Effect.provideService(
        FetchHttpClient.Fetch,
        Object.assign(() => Promise.resolve(response), { preconnect: () => undefined }),
      ),
    ),
  )
}

describe.skipIf(!modelProviderIntegration.url)("model provider persistence", () => {
  let db: ReturnType<typeof getAuthDatabase>
  let organizationId: string
  let agentId: string
  beforeAll(() => runAppEffect(Effect.void))
  beforeEach(async () => {
    db = getAuthDatabase()
    await db.execute(sql`truncate "organization" cascade`)
    const [created] = await db
      .insert(organization)
      .values({ domain: "example.com", name: "Models", slug: "models" })
      .returning()
    organizationId = created!.id
    const [createdAgent] = await db
      .insert(agent)
      .values({ organizationId, name: "Assistant", systemPrompt: "Help" })
      .returning()
    agentId = createdAgent!.id
  })

  test("keeps identical upstream models in distinct provider instances and binds ciphertext to its row", async () => {
    await runAppEffect(saveIntegrationProvider(organizationId))
    const gatewayId = await runAppEffect(
      saveIntegrationProvider(organizationId, {
        name: "Gateway",
        providerType: "openai",
        api: "chat-completions",
        baseUrl: "https://gateway.example/v1",
        apiKey: "gateway-secret",
      }),
    )
    const providers = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) => service.list({ organizationId })),
    )
    expect(providers).toHaveLength(2)
    const gateway = providers.find((provider) => provider.id === gatewayId)!
    const production = providers.find((provider) => provider.id !== gatewayId)!
    expect(gateway.models[0]!.id).not.toBe(production.models[0]!.id)
    expect(JSON.stringify(providers)).not.toContain(modelIntegrationKey)
    expect(JSON.stringify(providers)).not.toContain("gateway-secret")
    await db
      .insert(agentModel)
      .values({ organizationId, agentId, providerModelId: gateway.models[0]!.id, position: 0 })
    const configuration = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.resolveForAgent({ organizationId, agentId }),
      ),
    )
    expect(configuration).toMatchObject({
      apiKey: "gateway-secret",
      baseUrl: "https://gateway.example/v1",
      modelId: "same-model",
      providerId: gatewayId,
      api: "chat-completions",
    })
    const [source] = await db
      .select({ ciphertext: sql<string>`${modelProvider.credentials}::text` })
      .from(modelProvider)
      .where(
        and(eq(modelProvider.organizationId, organizationId), eq(modelProvider.id, production.id)),
      )
    await db.execute(
      sql`update model_provider set credentials = ${source!.ciphertext}, updated_at = now() where organization_id = ${organizationId} and id = ${gatewayId}`,
    )
    const refused = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.resolveForAgent({ organizationId, agentId }),
      ).pipe(Effect.flip),
    )
    expect(refused._tag).toBe("ModelProviderUnreadable")
    await runAppEffect(
      saveIntegrationProvider(organizationId, {
        id: gatewayId,
        lockVersion: 0,
        name: "Gateway",
        api: "chat-completions",
        baseUrl: "https://gateway.example/v1",
        apiKey: "repaired-gateway-secret",
      }),
    )
    expect(
      await runAppEffect(
        Effect.flatMap(ModelProviders, (service) =>
          service.resolveForAgent({ organizationId, agentId }),
        ),
      ),
    ).toMatchObject({ providerId: gatewayId, apiKey: "repaired-gateway-secret" })
  })

  test("persists normalized catalog data and retains it after an invalid refresh", async () => {
    const untrusted = await runAppEffect(
      saveIntegrationProvider(organizationId, {
        models: [
          {
            modelId: "unknown",
            name: "Unknown",
            configuration: {
              ...modelTestConfiguration,
              pricingSource: { kind: "catalog", modelId: "unknown" },
            },
          },
        ],
      }).pipe(Effect.flip),
    )
    expect(untrusted._tag).toBe("ModelConfigurationMissing")
    const previous = await runAppEffect(readModelPriceCatalog)
    const providers = Object.values(modelPriceCatalogProviderIds).map((id) => ({
      id,
      api_pattern: `${id}.com`,
      models: [
        {
          id: "test-model",
          match: { equals: "test-model" },
          context_window: 128_000,
          prices: [
            { prices: { input_mtok: 1, output_mtok: 2 } },
            {
              constraint: { start_date: "2020-01-01" },
              prices: { input_mtok: 3, output_mtok: 4 },
            },
          ],
        },
      ],
    }))
    try {
      await refreshIntegrationCatalog(Response.json(providers))
      const refreshed = await runAppEffect(readModelPriceCatalog)
      const [stored] = await db
        .select({
          catalog: configTable.value,
          encryptedValue: sql<string | null>`${configTable.value}::text`,
        })
        .from(configTable)
        .where(eq(configTable.key, "model_price_catalog"))
      expect(stored!.catalog).toEqual({
        key: "model_price_catalog",
        value: JSON.stringify(refreshed),
      })
      expect(stored!.encryptedValue).not.toContain("test-model")
      const settings = await runAppEffect(Effect.flatMap(Config, (config) => config.readStored))
      expect(settings.rows?.some((row) => row.key === "model_price_catalog")).toBe(false)
      expect(
        catalogModelConfiguration({
          catalog: refreshed,
          providerType: "openai",
          modelId: "test-model",
        })?.prices,
      ).toEqual({ inputPerMillion: "3", outputPerMillion: "4" })
      const providerId = await runAppEffect(
        saveIntegrationProvider(organizationId, {
          models: [{ modelId: "test-model", name: "Catalog model" }],
        }),
      )
      const withoutModel = {
        ...refreshed,
        providers: refreshed.providers.map((provider) => ({
          ...provider,
          models: provider.models.map((model) => ({
            ...model,
            id: "replacement",
            match: { equals: "replacement" },
          })),
        })),
      }
      await runAppEffect(writeModelPriceCatalog(withoutModel))
      await runAppEffect(
        saveIntegrationProvider(organizationId, {
          id: providerId,
          lockVersion: 0,
          name: "Renamed after removal",
          models: [
            {
              modelId: "test-model",
              name: "Catalog model",
              configuration: {
                ...modelTestConfiguration,
                pricingSource: { kind: "catalog", modelId: "test-model" },
              },
            },
          ],
        }),
      )
      const retained = await runAppEffect(
        Effect.flatMap(ModelProviders, (service) =>
          service.get({ organizationId, id: providerId }),
        ),
      )
      expect(retained!.models[0]!.configuration).toMatchObject({
        pricingSource: { kind: "catalog" },
        prices: { inputPerMillion: "3", outputPerMillion: "4" },
      })

      const cancelDownload = vi.fn()
      for (const response of [
        Response.json([{ id: "openai", api_pattern: "openai.com", models: [] }]),
        new Response(Buffer.concat([Buffer.from(JSON.stringify(providers)), Uint8Array.of(0xc3)])),
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(9 * 1024 * 1024))
            },
            cancel: cancelDownload,
          }),
        ),
      ]) {
        await expect(refreshIntegrationCatalog(response)).rejects.toThrow()
        expect(await runAppEffect(readModelPriceCatalog)).toEqual(withoutModel)
      }
      expect(cancelDownload).toHaveBeenCalledOnce()
      await db.execute(
        sql`update config set value = 'unreadable' where key = 'model_price_catalog'`,
      )
      expect(await runAppEffect(readModelPriceCatalog)).not.toEqual(withoutModel)
    } finally {
      await runAppEffect(writeModelPriceCatalog(previous))
    }
  })

  test("aborts stalled catalog bodies on timeout without replacing the snapshot", async () => {
    const previous = await runAppEffect(readModelPriceCatalog)
    await runAppEffect(
      Effect.gen(function* () {
        const started = yield* Deferred.make<AbortSignal>()
        const cancelDownload = vi.fn()
        const fetch = (_input: RequestInfo | URL, init?: RequestInit) =>
          Promise.resolve(
            new Response(
              new ReadableStream(
                {
                  pull() {
                    Deferred.doneUnsafe(started, Effect.succeed(init!.signal!))
                  },
                  cancel: cancelDownload,
                },
                { highWaterMark: 0 },
              ),
            ),
          )
        const fiber = yield* modelPriceCatalogRefresh.pipe(
          Effect.provideService(
            FetchHttpClient.Fetch,
            Object.assign(fetch, { preconnect: () => undefined }),
          ),
          Effect.forkChild,
        )
        const signal = yield* Deferred.await(started)
        yield* TestClock.adjust("30 seconds")
        expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
        expect(signal.aborted).toBe(true)
        expect(cancelDownload).toHaveBeenCalledOnce()
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(await runAppEffect(readModelPriceCatalog)).toEqual(previous)
  })

  test("rejects foreign model assignments and protects models in use, including stale provider writes", async () => {
    const providerId = await runAppEffect(saveIntegrationProvider(organizationId))
    const provider = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) => service.get({ organizationId, id: providerId })),
    )
    const modelId = provider!.models[0]!.id
    const [foreign] = await db
      .insert(organization)
      .values({ domain: "example.com", name: "Foreign", slug: "foreign" })
      .returning()
    const refusal = await runAppEffect(
      Effect.flatMap(Agents, (service) =>
        service.create({
          organizationId: foreign!.id,
          fields: {
            name: "Foreign agent",
            systemPrompt: "Help",
            attachmentsEnabled: true,
            webAccessEnabled: false,
            sandboxProviderId: null,
            modelIds: [modelId],
          },
        }),
      ).pipe(Effect.flip),
    )
    expect(refusal._tag).toBe("AgentModelInvalid")
    expect(await db.select().from(agent).where(eq(agent.organizationId, foreign!.id))).toEqual([])
    await db
      .insert(agentModel)
      .values({ organizationId, agentId, providerModelId: modelId, position: 0 })
    const disable = await runAppEffect(
      saveIntegrationProvider(organizationId, {
        id: providerId,
        lockVersion: 0,
        models: [],
        apiKey: null,
      }).pipe(Effect.flip),
    )
    expect(disable.message).toBe(
      "Remove these models from the agent Assistant before disabling them or deleting the provider",
    )
    const remove = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.remove({ organizationId, id: providerId, lockVersion: 0 }),
      ).pipe(Effect.flip),
    )
    expect(remove.message).toBe(disable.message)
    await runAppEffect(
      saveIntegrationProvider(organizationId, {
        id: providerId,
        lockVersion: 0,
        name: "Renamed",
        apiKey: null,
      }),
    )
    const stale = await runAppEffect(
      saveIntegrationProvider(organizationId, {
        id: providerId,
        lockVersion: 0,
        apiKey: null,
      }).pipe(Effect.flip),
    )
    expect(stale._tag).toBe("ModelProviderChanged")
  })

  test("refuses private provider endpoints unless the deployment allows them", async () => {
    for (const baseUrl of ["http://169.254.169.254/latest", "https://127.0.0.1:11434/v1"]) {
      const refused = await runAppEffect(
        saveIntegrationProvider(organizationId, { baseUrl }).pipe(Effect.flip),
      )
      expect(refused._tag).toBe("ModelProviderEndpointNotAllowed")
    }
    vi.stubEnv("ALLOW_PRIVATE_MODEL_ENDPOINTS", "true")
    await runAppEffect(Effect.flatMap(Config, (config) => config.invalidate))
    await runAppEffect(
      saveIntegrationProvider(organizationId, { baseUrl: "http://127.0.0.1:11434/v1" }),
    )
    vi.unstubAllEnvs()
    await runAppEffect(Effect.flatMap(Config, (config) => config.invalidate))
  })

  test("validates saved model ownership and revision before reading credentials for a test", async () => {
    const id = await runAppEffect(saveIntegrationProvider(organizationId))
    await runAppEffect(saveIntegrationProvider(organizationId, { name: "Other provider" }))
    const providers = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) => service.list({ organizationId })),
    )
    const modelId = providers.find((provider) => provider.id === id)!.models[0]!.id
    const otherModelId = providers.find((provider) => provider.id !== id)!.models[0]!.id
    await db.insert(providerModel).values({
      organizationId,
      modelProviderId: id,
      modelId: "damaged-model",
      name: "Damaged configuration",
    })
    await db.execute(
      sql`update provider_model set configuration = '{}'::jsonb where organization_id = ${organizationId} and model_provider_id = ${id} and model_id = 'damaged-model'`,
    )
    await db.execute(
      sql`update model_provider set credentials = 'corrupt', updated_at = now() where organization_id = ${organizationId} and id = ${id}`,
    )
    for (const request of [
      { organizationId: SecureRandom.uuidV7Unsafe(), id, lockVersion: 0, modelId },
      { organizationId, id, lockVersion: 0, modelId: otherModelId },
      { organizationId, id, lockVersion: 1, modelId },
    ]) {
      const refused = await runAppEffect(
        Effect.flatMap(ModelProviders, (service) => service.testModel(request)).pipe(Effect.flip),
      )
      expect(refused._tag).toBe("ModelProviderChanged")
    }
    const unreadable = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.testModel({ organizationId, id, lockVersion: 0, modelId }),
      ).pipe(Effect.flip),
    )
    expect(unreadable._tag).toBe("ModelProviderUnreadable")
    await runAppEffect(
      saveIntegrationProvider(organizationId, { id, lockVersion: 0, apiKey: "replacement-secret" }),
    )
    expect(
      await runAppEffect(
        Effect.flatMap(ModelProviders, (service) => service.get({ organizationId, id })),
      ),
    ).toMatchObject({
      credentialsReadable: true,
      apiKeyHint: "cret",
      lockVersion: 1,
    })
  })

  test("requires the key again when a connection moves to another URL or provider type", async () => {
    const id = await runAppEffect(saveIntegrationProvider(organizationId))
    await expect(
      runAppEffect(
        saveIntegrationProvider(organizationId, { id, lockVersion: 0, api: "anthropic-messages" }),
      ),
    ).rejects.toThrow("Invalid model provider settings")
    for (const change of [
      { baseUrl: "https://elsewhere.example/v1" },
      { providerType: "anthropic" as const, api: "anthropic-messages" as const },
    ]) {
      const refused = await runAppEffect(
        saveIntegrationProvider(organizationId, {
          id,
          lockVersion: 0,
          apiKey: null,
          ...change,
        }).pipe(Effect.flip),
      )
      expect(refused._tag).toBe("ModelProviderKeyMissing")
    }
    await db.execute(
      sql`update provider_model set configuration = '{}'::jsonb where organization_id = ${organizationId} and model_provider_id = ${id}`,
    )
    await runAppEffect(
      saveIntegrationProvider(organizationId, {
        id,
        lockVersion: 0,
        providerType: "anthropic",
        api: "anthropic-messages",
        baseUrl: "https://api.anthropic.com",
        apiKey: "replacement-secret",
      }),
    )
    expect(
      await runAppEffect(
        Effect.flatMap(ModelProviders, (service) => service.get({ organizationId, id })),
      ),
    ).toMatchObject({ providerType: "anthropic", credentialsReadable: true, lockVersion: 1 })
  })

  test("deletes an unassigned provider even when its encrypted key is unreadable", async () => {
    const id = await runAppEffect(saveIntegrationProvider(organizationId))
    await db.execute(
      sql`update model_provider set credentials = 'corrupt', updated_at = now() where organization_id = ${organizationId} and id = ${id}`,
    )
    await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.remove({ organizationId, id, lockVersion: 0 }),
      ),
    )
    expect(
      await db.select().from(modelProvider).where(eq(modelProvider.organizationId, organizationId)),
    ).toEqual([])
  })

  test("reports setup readiness from the default agent's assignments only", async () => {
    const providerId = await runAppEffect(saveIntegrationProvider(organizationId))
    const provider = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) => service.get({ organizationId, id: providerId })),
    )
    const [defaultAgent] = await db
      .insert(agent)
      .values({ organizationId, name: "Default", systemPrompt: "Help" })
      .returning()
    await db
      .insert(organizationConfiguration)
      .values({ organizationId, defaultAgentId: defaultAgent!.id })
    await db
      .insert(agentModel)
      .values({ organizationId, agentId, providerModelId: provider!.models[0]!.id, position: 0 })
    const setup = () =>
      runAppEffect(
        Effect.flatMap(ModelProviders, (service) => service.setupState({ organizationId })),
      )
    expect(await setup()).toMatchObject({
      defaultAgentId: formatAgentId({ organizationId, id: defaultAgent!.id }),
      defaultAgentModelCount: 0,
    })
    await db.insert(agentModel).values({
      organizationId,
      agentId: defaultAgent!.id,
      providerModelId: provider!.models[0]!.id,
      position: 0,
    })
    expect((await setup()).defaultAgentModelCount).toBe(1)
    await db
      .update(organizationConfiguration)
      .set({ defaultAgentId: null })
      .where(eq(organizationConfiguration.organizationId, organizationId))
    expect(await setup()).toMatchObject({ defaultAgentId: null, defaultAgentModelCount: 0 })
  })

  test("replaces ordered agent assignments atomically and makes the first model the default", async () => {
    const providerId = await runAppEffect(
      saveIntegrationProvider(organizationId, {
        models: [
          { modelId: "first", configuration: modelTestConfiguration, name: "First" },
          { modelId: "second", configuration: modelTestConfiguration, name: "Second" },
        ],
      }),
    )
    const provider = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) => service.get({ organizationId, id: providerId })),
    )
    const modelIds = provider!.models.map((model) => model.id).reverse()
    await runAppEffect(
      Effect.flatMap(Agents, (service) =>
        service.update({
          organizationId,
          agentId: formatAgentId({ organizationId, id: agentId }),
          lockVersion: 0,
          fields: {
            name: "Assistant",
            systemPrompt: "Help",
            attachmentsEnabled: true,
            webAccessEnabled: false,
            sandboxProviderId: null,
            modelIds,
          },
        }),
      ),
    )
    const configuration = await runAppEffect(
      Effect.flatMap(ModelProviders, (service) =>
        service.resolveForAgent({ organizationId, agentId }),
      ),
    )
    expect(configuration!.modelId).toBe("second")
    const edited = await runAppEffect(
      Effect.flatMap(Agents, (service) =>
        service.get({ organizationId, agentId: formatAgentId({ organizationId, id: agentId }) }),
      ),
    )
    expect(edited.modelIds).toEqual(modelIds)

    await runAppEffect(
      Effect.gen(function* () {
        const agents = yield* Agents
        const database = yield* Database
        const target = { organizationId, agentId: edited.id }
        yield* agents.setDefault(target)
        const configuration = () =>
          database.query.organizationConfiguration.findFirst({ where: { organizationId } })
        const before = yield* configuration()
        yield* database.transaction(() =>
          Effect.gen(function* () {
            const failed = yield* agents
              .update({
                ...target,
                lockVersion: edited.lockVersion,
                fields: {
                  name: "Must roll back",
                  systemPrompt: "Help",
                  attachmentsEnabled: true,
                  webAccessEnabled: false,
                  sandboxProviderId: null,
                  modelIds: ["019a0000-0000-7000-8000-000000000099"],
                },
              })
              .pipe(Effect.flip)
            expect(failed._tag).toBe("AgentModelInvalid")
            expect(yield* agents.get(target)).toEqual(edited)
            expect(
              (yield* agents.remove({ ...target, lockVersion: 0 }).pipe(Effect.flip))._tag,
            ).toBe("AgentChanged")
            expect(yield* configuration()).toEqual(before)
          }),
        )
        yield* agents.remove({ ...target, lockVersion: edited.lockVersion })
        expect(yield* configuration()).toMatchObject({
          defaultAgentId: null,
          lockVersion: before!.lockVersion + 1,
        })
        expect((yield* agents.get(target).pipe(Effect.flip))._tag).toBe("AgentNotFound")
      }),
    )
  })
})

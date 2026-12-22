import { SecureRandom } from "effect/crypto"
import { Effect, Schema } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChatSubmissionReceiptSchema } from "./threads.server"
import { chatArtifactResponse, chatFileSuccess } from "./files.server"
import { ChatCapabilitiesSchema, UploadedChatFileSchema } from "@/lib/chat/schemas"
import { CHAT_SANDBOX_MAX_ARTIFACT_BYTES } from "@/lib/chat/sandbox/constants"
import { ChatRunTooLarge } from "./errors.ts"
import { artifactContentDisposition } from "@/lib/chat/sandbox/artifacts"
import { ApiUuidSchema, NonEmptyStringSchema, UuidV7Schema } from "@/lib/schemas.ts"
import { TenantIdSchema } from "@/db/schema/organizations"
import {
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiSchema,
  OpenApi,
} from "effect/http-api"
import type { ApiV1 } from "../../-lib/contract.server"
import { restResourceSecurity } from "../../-lib/shared.server"

const chatRunInput = Schema.Struct({
  threadId: UuidV7Schema,
  runId: Schema.String,
  messages: Schema.Array(Schema.Unknown),
  tools: Schema.Array(Schema.Unknown),
  context: Schema.Array(Schema.Unknown),
  forwardedProps: Schema.StructWithRest(
    Schema.Struct({ clientId: ApiUuidSchema, quickReplies: Schema.optionalKey(Schema.Boolean) }),
    [Schema.Record(Schema.String, Schema.Unknown)],
  ),
  state: Schema.optionalKey(Schema.Unknown),
  parentRunId: Schema.optionalKey(Schema.String),
}).annotate({
  identifier: "ChatRunInput",
  description:
    "AG-UI RunAgentInput, validated by TanStack AI. Use the saved conversation UUID as threadId, send exactly one new user message and set forwardedProps.clientId. The server appends to the current history path, loads saved context, and uses the conversation's selected agent. Replacement history, resume entries, and systemPrompt are rejected. Set forwardedProps.quickReplies to true to allow optional draft suggestions for this turn. forwardedProps.debug is development-only. Maximum request size: 32 MiB.",
  examples: [
    {
      threadId: "019a0000-0000-7000-8000-000000000004",
      runId: "run-7",
      messages: [{ id: "message-1", role: "user", content: "Hello!" }],
      tools: [],
      context: [],
      forwardedProps: {
        clientId: "019a0000-0000-7000-8000-000000000003",
      },
    },
  ],
})

const chatAttachmentInput = Schema.Struct({
  agentId: Schema.optionalKey(Schema.String),
  type: Schema.Literals(["image", "document"]),
  source: Schema.Struct({
    type: Schema.Literal("data"),
    value: Schema.String,
    mimeType: Schema.String,
  }),
  metadata: Schema.Struct({ filename: Schema.String }),
}).annotate({ identifier: "UploadChatFileBody" })

const chatFileInput = Schema.Union([
  chatAttachmentInput,
  Schema.Struct({
    type: Schema.Literal("artifact"),
    data: Schema.Uint8ArrayFromBase64,
    grant: Schema.Struct({
      thread_id: UuidV7Schema,
      source_message_id: UuidV7Schema,
      source_part_id: ApiUuidSchema,
      response_target_id: ApiUuidSchema,
      client_id: ApiUuidSchema,
    }),
  }),
]).annotate({ identifier: "UploadChatFileInput" })

export const chatApi = HttpApiGroup.make("chat", { topLevel: true })
  .add(
    HttpApiEndpoint.post("uploadChatFile", "/chat/files", {
      payload: chatFileInput,
      success: UploadedChatFileSchema,
    })
      .annotate(OpenApi.Summary, "Upload a chat file")
      .annotate(
        OpenApi.Description,
        "Upload a file using a synchronized tenant user JWT. Attachment file IDs are private until sending associates them with a message using source: { type: 'file', value: fileId }. For a browser artifact, pass the committed tool grant and encode at most 10 MiB of file bytes as base64. An identical retry returns the same file ID. Maximum request size: 32 MiB.",
      ),
    HttpApiEndpoint.post("runChat", "/chat", {
      headers: Schema.Struct({
        "idempotency-key": Schema.optionalKey(
          NonEmptyStringSchema.check(Schema.isMaxCodePoints(255)),
        ),
      }),
      payload: chatRunInput,
      success: [
        HttpApiSchema.StreamUint8Array({ contentType: "text/event-stream" }),
        ChatSubmissionReceiptSchema,
      ],
    })
      .annotate(OpenApi.Summary, "Run chat")
      .annotate(
        OpenApi.Description,
        "Save one new user message and stream an AG-UI agent run for a conversation participant using a synchronized tenant user JWT. An optional Idempotency-Key retains acceptance for 24 hours. An identical retry returns an application/json admission receipt without generation. Changed input under the same key returns 400 and simultaneous use returns 409. HTTP failures before streaming use AstralBeamApiError. Once streaming starts, failures use RUN_ERROR events. Submit tool results to the conversation's tool-results endpoint. Disconnecting cancels the foreground run and preserves saved history. Limited to 20 new turns per minute per organization, tenant, and user.",
      ),
    HttpApiEndpoint.get("getChatConfig", "/chat/config", {
      query: Schema.Struct({ agentId: Schema.optionalKey(Schema.String) }),
      success: Schema.Struct({
        capabilities: ChatCapabilitiesSchema,
      }).annotate({ identifier: "ChatConfiguration" }),
    })
      .annotate(OpenApi.Summary, "Get chat capabilities")
      .annotate(
        OpenApi.Description,
        "Read the selected agent's attachment and browser sandbox grants using a tenant user JWT. Omit agentId to use the organization's default agent. Client settings may narrow these grants, never widen them.",
      ),
    HttpApiEndpoint.get("getChatUsage", "/chat/usage", {
      query: Schema.Struct({ threadId: Schema.optionalKey(UuidV7Schema) }),
      success: Schema.Struct({
        usageLimits: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            name: Schema.String,
            scope: Schema.Literals(["global", "tenant", "tenant_user", "thread"]),
            metric: Schema.Literals(["tokens", "spend"]),
            amount: Schema.String,
            used: Schema.String,
            resetsAt: Schema.NullOr(Schema.String),
          }),
        ),
      }).annotate({ identifier: "ChatUsage" }),
    })
      .annotate(OpenApi.Summary, "Get usage limits")
      .annotate(
        OpenApi.Description,
        "Read the usage limits that apply to the current tenant user and how much of each is used, using a tenant user JWT. Amounts and usage are decimal strings, in tokens or US dollars. resetsAt is null until usage opens a window. Pass the threadId of a conversation you participate in to include per-conversation limits.",
      ),
  )
  .annotateEndpoints(OpenApi.Override, { security: [{ astralBeamToken: [] }] })
  .add(
    HttpApiEndpoint.get("getThreadAttachment", "/chat/files", {
      query: Schema.Struct({
        threadId: Schema.optionalKey(UuidV7Schema),
        tenantId: Schema.optionalKey(TenantIdSchema),
        fileId: UuidV7Schema,
        filename: Schema.optionalKey(Schema.String),
        delivery: Schema.optionalKey(Schema.Literal("direct")),
      }),
      success: chatFileSuccess,
    })
      .annotate(OpenApi.Override, restResourceSecurity)
      .annotate(OpenApi.Summary, "Download a chat file")
      .annotate(
        OpenApi.Description,
        "Pass the fileId from a saved message, its threadId, and an optional download filename. Tenant JWTs require current conversation membership. Administrative reads also pass tenantId and require directory-read permission through an Organization API key, Organization-management JWT, or signed Tenant admin JWT. Send X-File-Preview: true for a cached thumbnail, or 204 when unavailable. Only the uploader's unsent previews may omit threadId. Original proxied downloads verify stored bytes. Request delivery=direct to receive 204 with a short-lived S3 URL in Location after authorization. A preview may still return 204 without Location when unavailable. Fetch storage URLs without application credentials and do not cache these capability responses.",
      ),
  )

export function chatHandlers(api: typeof ApiV1) {
  return HttpApiBuilder.group(
    api,
    "chat",
    Effect.fnUntraced(function* (handlers) {
      const { authenticateChatRequest } = yield* Effect.promise(() => import("@/lib/chat/auth"))
      const { Chat } = yield* Effect.promise(() => import("@/lib/chat/chat"))
      const { ChatThreads } = yield* Effect.promise(() => import("@/lib/chat/threads/threads"))
      const { prepareManagedChat } = yield* Effect.promise(
        () => import("@/lib/chat/threads/commands"),
      )
      const {
        consumeChatRateLimit,
        readChatRunParams,
        chatAdmissionResponse,
        readChatRequestBody,
      } = yield* Effect.promise(() => import("./run.server"))
      const { ChatFiles } = yield* Effect.promise(
        () => import("@/lib/chat/attachments/attachments"),
      )
      const { ChatAttachmentsDisabled } = yield* Effect.promise(() => import("@/lib/chat/errors"))
      const { ChatThreadInvalid, ChatThreadNotFound } = yield* Effect.promise(
        () => import("@/lib/chat/threads/errors"),
      )
      const { authenticateRestRequest, consumeRestRateLimit } = yield* Effect.promise(
        () => import("../../-lib/auth.server"),
      )
      const { UsageLimits } = yield* Effect.promise(
        () => import("@/lib/usage-limits/usage-limits.server"),
      )
      const usageLimits = yield* UsageLimits
      const files = yield* ChatFiles
      const chat = yield* Chat
      const threads = yield* ChatThreads
      const services = yield* Effect.context<
        | Effect.Services<ReturnType<typeof authenticateChatRequest>>
        | Effect.Services<ReturnType<typeof authenticateRestRequest>>
        | Effect.Services<ReturnType<typeof consumeChatRateLimit>>
        | Effect.Services<ReturnType<typeof prepareManagedChat>>
        | Effect.Services<ReturnType<typeof chatAdmissionResponse>>
      >()
      const authenticate = (request: HttpServerRequest.HttpServerRequest) =>
        HttpServerRequest.toWeb(request).pipe(
          Effect.orDie,
          Effect.flatMap(authenticateChatRequest),
          Effect.provideContext(services),
        )
      return handlers
        .handleRaw(
          "uploadChatFile",
          Effect.fn("uploadChatFile")(function* ({ request }) {
            const principal = yield* authenticate(request)
            yield* consumeChatRateLimit(principal, "upload").pipe(Effect.provideContext(services))
            const native = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
            const body = yield* readChatRequestBody(native)
            const input = yield* Schema.decodeUnknownEffect(chatFileInput)(body).pipe(
              Effect.mapError(() => new ChatThreadInvalid()),
            )
            if (input.type === "artifact") {
              if (input.data.length > CHAT_SANDBOX_MAX_ARTIFACT_BYTES)
                return yield* new ChatRunTooLarge()
              const { grant, data } = input
              const scope = yield* threads.resolveScope({ principal })
              const artifact = yield* threads.publishBrowserArtifact({
                scope,
                id: grant.thread_id,
                messageId: grant.source_message_id,
                partId: grant.source_part_id,
                targetId: grant.response_target_id,
                clientId: grant.client_id,
                bytes: data,
              })
              return HttpServerResponse.jsonUnsafe(artifact)
            }
            if (!(yield* chat.capabilities({ principal, agentId: input.agentId })).attachments)
              return yield* new ChatAttachmentsDisabled()
            const scope = yield* threads.resolveScope({ principal })
            const payload = yield* files.store({
              scope,
              payload: {
                version: 1,
                parts: [
                  {
                    id: SecureRandom.uuidV7Unsafe(),
                    type: input.type,
                    source: input.source,
                    metadata: input.metadata,
                  },
                ],
              },
            })
            const source = payload.parts[0]!.source as {
              id: string
              mimeType: string
              byteSize: number
            }
            return HttpServerResponse.jsonUnsafe({
              fileId: source.id,
              mimeType: source.mimeType,
              byteSize: source.byteSize,
            })
          }),
        )
        .handleRaw(
          "runChat",
          Effect.fn("runChat")(function* ({ request }) {
            const principal = yield* authenticate(request)
            yield* consumeChatRateLimit(principal, "message").pipe(Effect.provideContext(services))
            const native = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
            const params = yield* readChatRunParams(native)
            const scope = yield* threads.resolveScope({ principal })
            const { admission, receipt, clientId } = yield* prepareManagedChat({
              scope,
              params,
              idempotencyKey: native.headers.get("Idempotency-Key") ?? undefined,
              usageLimitIds: principal.usageLimitIds,
            }).pipe(Effect.provideContext(services))
            if (!admission)
              return HttpServerResponse.jsonUnsafe(
                yield* Schema.encodeEffect(ChatSubmissionReceiptSchema)(receipt).pipe(Effect.orDie),
              )
            return yield* chatAdmissionResponse({ admission, params, principal, clientId }).pipe(
              Effect.provideContext(services),
            )
          }),
        )
        .handle(
          "getChatConfig",
          Effect.fn("getChatConfig")(function* ({ query, request }) {
            const principal = yield* authenticate(request)
            return { capabilities: yield* chat.capabilities({ principal, agentId: query.agentId }) }
          }),
        )
        .handle(
          "getChatUsage",
          Effect.fn("getChatUsage")(function* ({ query, request }) {
            const principal = yield* authenticate(request)
            const scope = yield* threads.resolveScope({ principal })
            // Per-conversation usage is visible only to the conversation's participants.
            if (query.threadId) yield* threads.get({ scope, id: query.threadId })
            const limits = yield* usageLimits.applicable({
              organizationId: principal.organization.id,
              listedIds: principal.usageLimitIds ?? [],
            })
            const statuses = yield* usageLimits.status({
              limits,
              subject: { ...scope, threadId: query.threadId },
            })
            return {
              usageLimits: statuses.map(({ limit, used, resetsAt }) => ({
                id: limit.id,
                name: limit.name,
                scope: limit.scope,
                metric: limit.metric,
                amount: limit.amount,
                used,
                resetsAt: resetsAt?.toISOString() ?? null,
              })),
            }
          }),
        )
        .handle(
          "getThreadAttachment",
          Effect.fn("getThreadAttachment")(function* ({ query, request }) {
            const preview = request.headers["x-file-preview"] === "true"
            let scope: Parameters<typeof files.read>[0]["scope"]
            if (query.tenantId) {
              const native = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
              const access = yield* authenticateRestRequest(native).pipe(
                Effect.provideContext(services),
              )
              if (!query.threadId) return yield* new ChatThreadInvalid()
              yield* threads.directoryGet({
                scope: access,
                tenantId: query.tenantId,
                id: query.threadId,
              })
              scope = {
                organizationId: access.organizationId,
                tenantId: query.tenantId,
                threadId: query.threadId,
              }
            } else {
              const principal = yield* authenticate(request)
              const access = yield* threads.resolveScope({ principal })
              yield* consumeRestRateLimit("chat-resource", [
                access.organizationId,
                access.tenantId,
                access.tenantUserId,
              ]).pipe(Effect.provideContext(services))
              if (query.threadId) yield* threads.get({ scope: access, id: query.threadId })
              else if (!preview) return yield* new ChatThreadInvalid()
              scope = {
                organizationId: access.organizationId,
                tenantId: access.tenantId,
                ...(query.threadId ? { threadId: query.threadId } : {}),
                ...(preview ? { tenantUserId: access.tenantUserId } : {}),
              }
            }
            const input = { scope, fileId: query.fileId, ...(preview ? { preview: true } : {}) }
            const path = preview ? "preview.webp" : (query.filename ?? "artifact")
            const file = yield* (
              query.delivery === "direct"
                ? files.download({
                    ...input,
                    contentDisposition: artifactContentDisposition(
                      preview ? "inline" : "attachment",
                      path,
                    ),
                  })
                : files.read(input)
            ).pipe(
              Effect.catchTag("ChatThreadInvalid", () => Effect.fail(new ChatThreadNotFound())),
            )
            return chatArtifactResponse({ ...file, path, preview })
          }),
        )
    }),
  )
}

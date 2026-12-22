import { createHmac, randomUUID } from "node:crypto"

import { SANDBOX_RUN_JAVASCRIPT_TOOL } from "@astralbeam/sdk/core"
import { defineSandbox, resolveHarnessCwd, type SandboxHandle } from "@tanstack/ai-sandbox"
import { Context, Deferred, Effect, Exit, Layer, Option, Ref, Scope } from "effect"

import { APP_HANDLE } from "@/lib/constants"
import type { ChatAgent } from "@/lib/agents/agents.server"
import { errorReason } from "@/lib/runtime/failure-report.server"
import { SandboxProviderFactory } from "@/lib/sandboxes/factory.server"
import { SandboxProviders } from "@/lib/sandboxes/providers.server"
import { CHAT_ATTACHMENT_UPLOAD_DIRECTORY } from "../attachments/constants"
import { CHAT_SANDBOX_FILE_TIMEOUT_MS } from "./constants"
import { makeChatSandboxLeases } from "./leases"
import { chatSandboxCall, logChatSandboxFailure } from "./operations"
import { ChatSandboxUnavailable } from "./errors.ts"
import { chatPrincipalScope } from "../identity"
import type { ChatAttachmentSource } from "../attachments/types"
import type { ChatParams, ChatPrincipal } from "../types"

export function selectChatSandbox(agent: ChatAgent, { tools }: ChatParams) {
  const { browserSandbox, sandboxProviderId } = agent
  if (!browserSandbox) return { browserSandbox, sandboxProviderId }
  const supported = tools.some(({ name }) => name === SANDBOX_RUN_JAVASCRIPT_TOOL)
  return { browserSandbox: supported ? browserSandbox : null, sandboxProviderId: null }
}

/** CUSTOM events show provisioning progress before a tool can return its result. */
export type ChatSandboxStatus = { readonly state: "starting" | "ready" | "error" }

/** One run's sandbox, provisioned on first use and shared by every tool call after it. */
export interface ChatSandboxSession {
  /** Provisions or resumes the sandbox once. A failed start is kept, not retried per tool call. */
  readonly acquire: (
    report: (status: ChatSandboxStatus) => Effect.Effect<void>,
  ) => Effect.Effect<SandboxHandle, ChatSandboxUnavailable>
  /** Refreshes uploads before a model phase without provisioning an unused sandbox. */
  readonly prepareUploads: (
    files: readonly ChatAttachmentSource[],
  ) => Effect.Effect<void, ChatSandboxUnavailable>
}

/** Upload failures fail startup so the agent never receives a workspace missing its attachments. */
const writeChatSandboxUploads = Effect.fn("writeChatSandboxUploads")(function* (
  handle: SandboxHandle,
  uploads: readonly ChatAttachmentSource[],
) {
  if (uploads.length === 0) return
  const directory = `${resolveHarnessCwd(handle)}/${CHAT_ATTACHMENT_UPLOAD_DIRECTORY}`
  // One level below a workspace that already exists, so this needs no recursive `mkdir`.
  yield* chatSandboxCall(
    (signal) => handle.fs.mkdir(directory, { signal }),
    CHAT_SANDBOX_FILE_TIMEOUT_MS,
  )
  yield* Effect.forEach(
    uploads,
    (upload) =>
      chatSandboxCall(async (signal) => {
        const file = "load" in upload ? await upload.load(signal) : upload
        return handle.fs.write(`${directory}/${file.handle}`, file.bytes, { signal })
      }, CHAT_SANDBOX_FILE_TIMEOUT_MS),
    { concurrency: "unbounded", discard: true },
  )
})

interface ChatSandboxSessionInput {
  readonly sandboxProviderId: string
  readonly agentId: string
  readonly principal: ChatPrincipal
  readonly threadId: string
  readonly runId: string
  readonly uploads: readonly ChatAttachmentSource[]
}

export class ChatSandboxes extends Context.Service<
  ChatSandboxes,
  {
    /** Resolves the agent's stored provider into a run's session without provisioning anything. */
    readonly session: (
      input: ChatSandboxSessionInput,
    ) => Effect.Effect<ChatSandboxSession | null, never, Scope.Scope>
  }
>()("astralbeam/chat/ChatSandboxes") {
  static readonly layerNoDeps = Layer.effect(
    ChatSandboxes,
    Effect.gen(function* () {
      const providers = yield* SandboxProviders
      const factory = yield* SandboxProviderFactory
      const acquireSandbox = yield* makeChatSandboxLeases
      const ownerId = randomUUID()

      const session = Effect.fn("ChatSandboxes.session")(
        function* (input: ChatSandboxSessionInput) {
          const organizationId = input.principal.organization.id
          const configuration = yield* providers.resolveConfiguration({
            organizationId,
            id: input.sandboxProviderId,
          })
          if (configuration.provider === "browser-javascript") return null
          const scope = yield* Scope.fork(yield* Effect.scope)
          const configurationId = createHmac("sha256", ownerId)
            .update(
              JSON.stringify([
                configuration.provider,
                [configuration.options, configuration.credentials].map((fields) =>
                  Object.entries(fields).sort(([left], [right]) => left.localeCompare(right)),
                ),
              ]),
            )
            .digest("hex")
          const principalScope = chatPrincipalScope(input.principal)
          const context = {
            threadId: input.threadId,
            runId: input.runId,
            tenant: { orgId: organizationId, userId: principalScope },
          }
          const started = yield* Deferred.make<SandboxHandle, ChatSandboxUnavailable>()
          const claimed = yield* Ref.make(false)
          const uploads = yield* Ref.make(input.uploads)
          const uploaded = new Set<string>()

          const start = (report: (status: ChatSandboxStatus) => Effect.Effect<void>) =>
            Effect.gen(function* () {
              // `ensure` is the whole resume-or-create algorithm and the slowest step of a
              // sandboxed run, which is why the status event goes out before it.
              yield* report({ state: "starting" })
              const connection = yield* factory.create(configuration.provider, configuration)
              const provider = yield* Effect.promise(() => connection.provider)
              const definition = defineSandbox({
                // Isolate lease owners and configuration changes without exposing credentials.
                id: `${APP_HANDLE}-chat-${configurationId}-${input.agentId}-${input.sandboxProviderId}`,
                provider,
                lifecycle: { reuse: "thread", snapshot: "none" },
              })
              // The upstream key is a 64-bit hash over a browser-supplied threadId, not a tenant boundary.
              const key = `${principalScope}\0${definition.key(context)}`
              const handle = yield* acquireSandbox({ key, definition, context }).pipe(
                Scope.provide(scope),
              )
              const files = yield* Ref.get(uploads)
              yield* writeChatSandboxUploads(handle, files)
              for (const file of files) uploaded.add(file.handle)
              yield* report({ state: "ready" })
              return handle
            }).pipe(
              Effect.onError(() => Scope.close(scope, Exit.void)),
              Effect.tapErrorTag("ChatSandboxOperationFailed", (error) =>
                logChatSandboxFailure("start", error),
              ),
              Effect.tapError(() => report({ state: "error" })),
              Effect.mapError(() => new ChatSandboxUnavailable()),
            )

          return {
            acquire: (report) =>
              Effect.flatMap(Ref.getAndSet(claimed, true), (alreadyClaimed) =>
                alreadyClaimed
                  ? Deferred.await(started)
                  : start(report).pipe(Effect.onExit((exit) => Deferred.done(started, exit))),
              ),
            prepareUploads: (files) =>
              Effect.gen(function* () {
                yield* Ref.set(uploads, files)
                const handle = yield* Deferred.poll(started)
                if (Option.isNone(handle)) return
                const running = yield* handle.value
                const additions = files.filter((file) => !uploaded.has(file.handle))
                yield* writeChatSandboxUploads(running, additions)
                for (const file of additions) uploaded.add(file.handle)
              }).pipe(Effect.mapError(() => new ChatSandboxUnavailable())),
          } satisfies ChatSandboxSession
        },
        Effect.tapError((error) =>
          Effect.logWarning("Chat sandbox configuration could not be read").pipe(
            Effect.annotateLogs({ reason: errorReason(error) }),
          ),
        ),
        Effect.orElseSucceed(() => null),
      )

      return ChatSandboxes.of({ session })
    }),
  )

  static readonly layer = ChatSandboxes.layerNoDeps.pipe(
    Layer.provide([SandboxProviders.layer, SandboxProviderFactory.layer]),
  )
}

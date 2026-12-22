import { OrganizationIdSchema, TenantIdSchema, TenantUserIdSchema } from "@/db/schema/organizations"
import { ChatFiles } from "@/lib/chat/attachments/attachments"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"

import { Agents } from "@/lib/agents/agents.server"
import { SandboxProviderUnreadable } from "@/lib/sandboxes/errors"
import { SandboxProviders } from "@/lib/sandboxes/providers.server"
import { UsageLimits } from "@/lib/usage-limits/usage-limits.server"
import type { ChatParams } from "../types"
import { ChatThreads, type ResolveToolsInput } from "./threads"
import { prepareManagedChat, resolveManagedChatTools } from "./commands"
import { ChatThreadForbidden } from "./errors"

const commandOrgId = OrganizationIdSchema.make("019a0000-0000-7000-8000-000000000001")
const commandTenantId = TenantIdSchema.make("019a0000-0000-7000-8000-000000000002")
const commandUserId = TenantUserIdSchema.make("019a0000-0000-7000-8000-000000000003")
const commandThreadId = "019a0000-0000-7000-8000-000000000004"
const commandScope = {
  organizationId: commandOrgId,
  tenantId: commandTenantId,
  tenantUserId: commandUserId,
}
const commandParams: ChatParams = {
  threadId: commandThreadId,
  runId: "run",
  messages: [{ id: "input", role: "user", content: "Hello" }],
  tools: [],
  state: undefined,
  aguiContext: [],
  forwardedProps: { clientId: commandUserId },
}

describe("managed conversation commands", () => {
  it.effect("authorizes the response target before traversing output or stored schemas", () => {
    let traversed = 0
    const output = Object.defineProperty({}, "value", {
      enumerable: true,
      get: () => {
        traversed++
        return 3
      },
    })
    const layer = Layer.succeed(ChatThreads, {
      authorizeToolResponse: (
        input: Parameters<typeof ChatThreads.Service.authorizeToolResponse>[0],
      ) => {
        assert.deepStrictEqual(input, {
          scope: commandScope,
          id: commandThreadId,
          messageId: commandThreadId,
          partId: "part",
          targetId: commandTenantId,
          clientId: commandUserId,
          outcome: "succeeded",
        })
        return Effect.fail(new ChatThreadForbidden())
      },
    } as unknown as typeof ChatThreads.Service)
    return Effect.gen(function* () {
      const error = yield* resolveManagedChatTools({
        scope: commandScope,
        id: commandThreadId,
        clientId: commandUserId,
        results: [
          {
            sourceMessageId: commandThreadId,
            sourcePartId: "part",
            responseTargetId: commandTenantId,
            outcome: "succeeded",
            output,
          },
        ],
      }).pipe(Effect.flip)
      assert.equal(error._tag, "ChatThreadForbidden")
      assert.equal(traversed, 0)
    }).pipe(Effect.provide(layer))
  })
  it.effect("requires a readable sandbox before accepting opaque attachments", () => {
    let admitted = 0
    let stored = 0
    let attachmentsEnabled = true
    let sandboxProviderId: string | null = null
    let browserSandbox: "javascript" | null = null
    let sandboxReadable = false
    const layer = Layer.mergeAll(
      Layer.mock(UsageLimits, {
        applicable: () => Effect.succeed([]),
        check: () => Effect.void,
      }),
      Layer.mock(ChatFiles, {
        store: ({ payload }) => {
          stored += 1
          return Effect.succeed(payload)
        },
        hydrate: ({ messages }) => Effect.succeed([...messages]),
      }),
      Layer.succeed(SqlClient.SqlClient, {} as SqlClient.SqlClient),
      Layer.succeed(Agents, {
        resolveForChat: () =>
          Effect.succeed({ attachmentsEnabled, sandboxProviderId, browserSandbox }),
      } as unknown as typeof Agents.Service),
      Layer.succeed(SandboxProviders, {
        resolveConfiguration: () =>
          sandboxReadable ? Effect.void : Effect.fail(new SandboxProviderUnreadable()),
      } as unknown as typeof SandboxProviders.Service),
      Layer.succeed(ChatThreads, {
        get: () => Effect.succeed({ agentId: commandThreadId }),
        admit: () => {
          admitted += 1
          return Effect.succeed({
            thread: { id: commandThreadId, lockVersion: 1 },
            inputMessage: { id: commandUserId },
          })
        },
      } as unknown as typeof ChatThreads.Service),
    )
    return Effect.gen(function* () {
      const input = { scope: commandScope, params: commandParams }
      yield* prepareManagedChat(input)
      for (const source of [
        { type: "url", value: "http://internal.invalid/image", mimeType: "image/png" },
        {
          type: "data",
          value: `${btoa("\x89PNG\r\n\x1a\n" + "x".repeat(30))}!`,
          mimeType: "image/png",
        },
        {
          type: "data",
          value: `data:application/pdf;base64,${btoa("%PDF-1.7" + "x".repeat(30))}!`,
          mimeType: "application/pdf",
        },
      ] as const) {
        const invalid = yield* prepareManagedChat({
          ...input,
          params: {
            ...commandParams,
            messages: [
              {
                id: "upload",
                role: "user",
                content: [
                  { type: source.mimeType === "application/pdf" ? "document" : "image", source },
                ],
              },
            ],
          },
        }).pipe(Effect.result)
        assert.equal(invalid._tag, "Failure")
      }
      const uploadParams: ChatParams = {
        ...commandParams,
        messages: [
          {
            id: "upload",
            role: "user",
            content: [
              {
                type: "document",
                source: {
                  type: "data",
                  value: btoa("name,amount\nSaved,12"),
                  mimeType: "application/octet-stream",
                },
                metadata: { filename: "sales.csv" },
              },
            ],
          },
        ],
      }
      for (const providerId of [null, commandThreadId]) {
        sandboxProviderId = providerId
        const unavailable = yield* prepareManagedChat({ ...input, params: uploadParams }).pipe(
          Effect.flip,
        )
        assert.equal(unavailable._tag, "ChatAttachmentSandboxRequired")
      }
      assert.equal(admitted, 1)
      assert.equal(stored, 1)
      sandboxReadable = true
      yield* prepareManagedChat({ ...input, params: uploadParams })
      browserSandbox = "javascript"
      const unsupported = yield* prepareManagedChat({ ...input, params: uploadParams }).pipe(
        Effect.flip,
      )
      assert.equal(unsupported._tag, "ChatAttachmentSandboxRequired")
      uploadParams.tools = [{ name: "sandbox_run_javascript", description: "", parameters: {} }]
      yield* prepareManagedChat({ ...input, params: uploadParams })
      attachmentsEnabled = false
      const disabled = yield* prepareManagedChat({ ...input, params: uploadParams }).pipe(
        Effect.flip,
      )
      assert.equal(disabled._tag, "ChatAttachmentsDisabled")
      assert.equal(admitted, 3)
    }).pipe(Effect.provide(layer))
  })

  it.effect(
    "validates outputs against the stored declaration and retains correlation without modifying calls",
    () => {
      const resolved: ResolveToolsInput[] = []
      const part = {
        id: "part",
        type: "tool-call",
        toolCallId: "provider-call",
        declaration: { outputSchema: { type: "integer", minimum: 1, maximum: 5 } },
      }
      const layer = Layer.succeed(ChatThreads, {
        authorizeToolResponse: () => Effect.succeed(part),
        resolveTools: (input: ResolveToolsInput) => {
          resolved.push(input)
          return Effect.succeed({})
        },
      } as unknown as typeof ChatThreads.Service)
      return Effect.gen(function* () {
        const input = {
          scope: commandScope,
          id: commandThreadId,
          clientId: commandUserId,
          results: [
            {
              sourceMessageId: commandThreadId,
              sourcePartId: "part",
              responseTargetId: commandTenantId,
              outcome: "succeeded" as const,
              output: 3,
            },
          ],
        }
        yield* resolveManagedChatTools(input)
        assert.deepInclude(resolved[0]!.results[0]!.payload.parts[0], {
          type: "tool-result",
          toolCallId: "provider-call",
          outcome: "succeeded",
          output: 3,
        })
        assert.equal(resolved[0]!.results[0]!.responseTargetId, commandTenantId)
        assert.isFalse("output" in part)
        for (const output of [0, 6, "3"]) {
          const invalid = yield* resolveManagedChatTools({
            ...input,
            results: [{ ...input.results[0]!, output }],
          }).pipe(Effect.result)
          assert.equal(invalid._tag, "Failure")
        }
        assert.lengthOf(resolved, 1)
        yield* resolveManagedChatTools({
          ...input,
          results: [{ ...input.results[0]!, outcome: "unknown", output: null }],
        })
        assert.lengthOf(resolved, 2)
      }).pipe(Effect.provide(layer))
    },
  )

  it.effect(
    "validates questionnaire answers against the saved questions and permits explicit closure",
    () => {
      const resolved: ResolveToolsInput[] = []
      const questions = [
        {
          name: "color",
          title: "Which color?",
          required: true,
          choices: [{ value: "red", label: "Red" }],
        },
        {
          name: "note",
          title: "Anything else?",
          choices: [],
          input: { label: "Note", placeholder: "Optional" },
        },
        {
          name: "extras",
          title: "Extras?",
          multiple: true,
          choices: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        },
      ]
      const answers = [
        { name: "color", question: "Which color?", answers: ["Red"] },
        { name: "note", question: "Anything else?", answers: [] },
        { name: "extras", question: "Extras?", answers: ["A", "B"] },
      ]
      const layer = Layer.succeed(ChatThreads, {
        authorizeToolResponse: () =>
          Effect.succeed({
            id: "part",
            type: "tool-call",
            toolCallId: "questionnaire",
            name: "ask_questionnaire",
            arguments: JSON.stringify({ items: questions }),
          }),
        resolveTools: (input: ResolveToolsInput) => {
          resolved.push(input)
          return Effect.succeed({})
        },
      } as unknown as typeof ChatThreads.Service)
      return Effect.gen(function* () {
        const input = {
          scope: commandScope,
          id: commandThreadId,
          clientId: commandUserId,
          results: [
            {
              sourceMessageId: commandThreadId,
              sourcePartId: "part",
              responseTargetId: commandTenantId,
              outcome: "succeeded" as const,
              output: { answers },
            },
          ],
        }
        for (const output of [
          { answers: answers.slice(1) },
          ...[
            { ...answers[0]!, name: "invented" },
            { ...answers[0]!, question: "Invented question" },
            { ...answers[0]!, answers: [123] },
            { ...answers[0]!, answers: [] },
            { ...answers[0]!, answers: ["red"] },
            { ...answers[0]!, answers: ["Red", "Red"] },
          ].map((answer) => ({ answers: [answer, ...answers.slice(1)] })),
          { answers: [answers[0]!, answers[0]!, answers[2]!] },
          { skipped: true, answers },
        ]) {
          const invalid = yield* resolveManagedChatTools({
            ...input,
            results: [{ ...input.results[0]!, output }],
          }).pipe(Effect.result)
          assert.equal(invalid._tag, "Failure")
        }
        assert.lengthOf(resolved, 0)
        yield* resolveManagedChatTools(input)
        yield* resolveManagedChatTools({
          ...input,
          results: [
            {
              ...input.results[0]!,
              output: {
                answers: [
                  answers[0]!,
                  { ...answers[1]!, answers: ["Free-form reply"] },
                  answers[2]!,
                ],
              },
            },
          ],
        })
        yield* resolveManagedChatTools({
          ...input,
          results: [{ ...input.results[0]!, output: { skipped: true } }],
        })
        for (const output of [null, { skipped: true }])
          yield* resolveManagedChatTools({
            ...input,
            results: [{ ...input.results[0]!, outcome: "skipped", output }],
          })
        yield* resolveManagedChatTools({
          ...input,
          results: [{ ...input.results[0]!, outcome: "unknown", output: null }],
        })
        assert.lengthOf(resolved, 6)
      }).pipe(Effect.provide(layer))
    },
  )
})

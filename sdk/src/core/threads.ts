import type { ChatClientSnapshot } from "@tanstack/ai-client"
import type { JwtOptions } from "../api/api.ts"
import type { MountAstralBeamChatOptions } from "../lib/types.ts"
import {
  getThreadAttachment,
  listChatMessages,
  type ChatHistoryPageEncodedMessagesItem,
  type GetThreadAttachmentParams,
} from "../api/generated/api.ts"

/** A saved conversation visible to the signed-in tenant user. */
export interface ChatThread {
  id: string
  title: string | null
  agentId: string | null
  version: number
  role: "viewer" | "member" | "manager"
  writerActive: boolean
  hasMessages: boolean
  updatedAt: string
}

export interface ChatPendingInteraction {
  sourceMessageId: string
  sourcePartId: string
  responseTargetId: string
  toolCallId: string
  targetTenantUserId: string | null
  targetClientId: string | null
  executionLocation: string
}

export interface SavedMessageMetadata {
  state: "draft" | "complete" | "interrupted"
  authorTenantUserId: string | null
  clientMessageId?: string | undefined
  turnMessageId: string | null
  turnState: ChatHistoryPageEncodedMessagesItem["turn_state"]
}

export type ChatMessage = ChatClientSnapshot["messages"][number]

/** Application identities extend TanStack's tool part without replacing its provider identity. */
export type ChatToolCallPart = Extract<ChatMessage["parts"][number], { type: "tool-call" }> & {
  upstreamToolCallId?: string
  applicationPartId?: string
  sourceMessageId?: string
  responseTargetId?: string
  widgetRenderId?: string
  savedToolTitle?: string
  resultOutcome?: "succeeded" | "failed" | "skipped" | "unknown"
}

export function newUuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  // UUIDv7 starts with a big-endian millisecond timestamp. https://www.rfc-editor.org/rfc/rfc9562.html#section-5.7
  const timestamp = Date.now()
  const view = new DataView(bytes.buffer)
  view.setUint16(0, Math.floor(timestamp / 0x1_0000_0000))
  view.setUint32(2, timestamp)
  bytes[6] = (bytes[6]! & 15) | 112
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function threadFromRecord(
  record: {
    id: string
    title: string | null
    agent_id: string | null
    version: number
    role: "viewer" | "member" | "manager"
    writer_active: boolean
    updated_at: string
  },
  hasMessages = true,
): ChatThread {
  return {
    id: record.id,
    title: record.title,
    agentId: record.agent_id,
    version: record.version,
    role: record.role,
    writerActive: record.writer_active,
    hasMessages,
    updatedAt: record.updated_at,
  }
}

export function savedToolCallId(messageId: string, partId: string, targetId?: string | null) {
  return `saved:${messageId}:${partId}${targetId ? `:${targetId}` : ""}`
}

/** Read the base64 payload of a file without the data URL prefix. */
export function readAttachmentData(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error("Could not read file"))
    reader.onload = () => {
      const url = reader.result as string
      resolve(url.slice(url.lastIndexOf(",") + 1))
    }
    reader.readAsDataURL(file)
  })
}

export async function loadThreadFile(
  params: GetThreadAttachmentParams,
  auth: JwtOptions,
  preview = false,
) {
  const response = await getThreadAttachment(params, {
    ...auth,
    headers: preview ? { "X-File-Preview": "true" } : {},
  })
  return response.blob()
}

export async function loadThreadMessages(
  id: string,
  options: JwtOptions,
  pageAfter?: string,
  liveToolMessageIds: ReadonlyMap<string, string> = new Map(),
) {
  const page = await listChatMessages(
    id,
    { page_size: 100, ...(pageAfter ? { page_after: pageAfter } : {}) },
    options,
  )
  const pendingInteractions: ChatPendingInteraction[] = page.pending_interactions.map(
    (pending) => ({
      sourceMessageId: pending.source_message_id,
      sourcePartId: pending.source_part_id,
      responseTargetId: pending.response_target_id,
      toolCallId:
        liveToolMessageIds.get(pending.tool_call_id) === pending.source_message_id
          ? pending.tool_call_id
          : savedToolCallId(
              pending.source_message_id,
              pending.source_part_id,
              pending.response_target_id,
            ),
      targetTenantUserId: pending.target_tenant_user_id,
      targetClientId: pending.target_client_id,
      executionLocation: pending.execution_location,
    }),
  )
  return {
    ...page,
    pendingInteractions,
  }
}

export function projectThreadMessages(
  records: readonly ChatHistoryPageEncodedMessagesItem[],
  pendingInteractions: readonly ChatPendingInteraction[] = [],
  liveToolMessageIds: ReadonlyMap<string, string> = new Map(),
) {
  const messages: ChatMessage[] = []
  const calls = new Map<string, ChatToolCallPart>()
  for (const message of records) {
    if (message.role === "tool") {
      for (const part of message.parts) {
        const call = calls.get(
          savedToolCallId(
            message.source_assistant_message_id!,
            message.source_tool_part_id!,
            message.response_target_id,
          ),
        )
        if (!call) continue
        call.output = part.output ?? null
        Object.assign(call, { resultOutcome: part.outcome })
        call.state = part.outcome === "succeeded" ? "complete" : "error"
      }
      continue
    }
    const parts = message.parts.flatMap((part) => {
      const source = part.source
      if (
        typeof part.type === "string" &&
        ["image", "document", "audio", "video"].includes(part.type) &&
        source &&
        typeof source === "object" &&
        !Array.isArray(source) &&
        "type" in source &&
        source.type === "attachment"
      )
        return [
          {
            ...part,
            source: { ...source, type: "url", value: "" },
            fileId: "id" in source && typeof source.id === "string" ? source.id : undefined,
          },
        ]
      if (part.type !== "tool-call") return [part]
      if (part.executionLocation === "provider") return [part]
      const toolCallId = String(part.toolCallId)
      const targets = Array.isArray(part.targets)
        ? part.targets.flatMap((target: unknown) =>
            target &&
            typeof target === "object" &&
            !Array.isArray(target) &&
            "id" in target &&
            typeof target.id === "string"
              ? [target.id]
              : [],
          )
        : pendingInteractions
            .filter(
              (pending) =>
                pending.sourceMessageId === message.id && pending.sourcePartId === part.id,
            )
            .map((pending) => pending.responseTargetId)
      return (targets.length ? targets : [undefined]).map((responseTargetId) => {
        const savedId = savedToolCallId(message.id, String(part.id), responseTargetId)
        const call = {
          ...part,
          savedToolTitle:
            part.declaration &&
            typeof part.declaration === "object" &&
            !Array.isArray(part.declaration) &&
            "title" in part.declaration &&
            typeof part.declaration.title === "string"
              ? part.declaration.title
              : undefined,
          id: liveToolMessageIds.get(toolCallId) === message.id ? toolCallId : savedId,
          upstreamToolCallId: toolCallId,
          applicationPartId: part.id,
          sourceMessageId: message.id,
          responseTargetId,
        } as unknown as ChatToolCallPart
        calls.set(savedId, call)
        return call
      })
    }) as ChatMessage["parts"]
    messages.push({
      id: message.id,
      role: message.role,
      parts,
      createdAt: new Date(message.created_at),
      metadata: {
        astralbeam: {
          state: message.state,
          authorTenantUserId: message.author_tenant_user_id,
          clientMessageId: message.client_message_id,
          turnMessageId: message.turn_message_id,
          turnState: message.turn_state,
        } satisfies SavedMessageMetadata,
      },
    })
  }
  return messages
}

export function chatPlacementKey(
  options: Pick<MountAstralBeamChatOptions, "placementKey" | "agentId">,
): string {
  return options.placementKey ?? options.agentId ?? "default"
}

/** Cache selection within this tab. Stored IDs are reauthorized before loading history. */
export function selectedThread(key: string, id?: string | null): string | undefined {
  try {
    if (id === undefined) return globalThis.sessionStorage?.getItem(key) ?? undefined
    if (id === null) globalThis.sessionStorage?.removeItem(key)
    else globalThis.sessionStorage?.setItem(key, id)
  } catch {
    // Storage may be disabled by the embedding host or browser privacy settings.
  }
  return undefined
}

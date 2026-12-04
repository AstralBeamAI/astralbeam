import type { UIMessage } from "@tanstack/ai-client"
import { webPartMetadata } from "./web.ts"
import type { AstralBeamChatState } from "./session.ts"
import type { ChatToolCallPart, SavedMessageMetadata } from "./threads.ts"

export const SUGGEST_REPLIES_TOOL = "suggest_replies"

/** A short button label and the complete editable message it inserts. */
export interface QuickReply {
  readonly label: string
  readonly text: string
}

export interface ChatQuickReplies {
  /** The final answer, below which this set is displayed. */
  readonly messageId: string
  readonly replies: readonly QuickReply[]
}

// JSON Schema maxLength counts Unicode code points. Reject oversized host strings before scanning.
function isQuickReplyText(text: unknown, limit: number): text is string {
  return (
    typeof text === "string" &&
    text.length <= limit * 2 &&
    (text.length <= limit || Array.from(text).length <= limit) &&
    text.trim().length > 0 &&
    text.isWellFormed() &&
    !text.includes("\0")
  )
}

/** Validates generated or host-provided presentation data without trusting tool arguments. */
export function readQuickReplies(value: unknown): readonly QuickReply[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 3) return []
  const candidates: readonly unknown[] = value
  const replies: QuickReply[] = []
  for (const reply of candidates) {
    if (
      !reply ||
      typeof reply !== "object" ||
      !("label" in reply) ||
      !("text" in reply) ||
      !isQuickReplyText(reply.label, 48) ||
      !isQuickReplyText(reply.text, 1_000)
    )
      return []
    const label = reply.label.trim().replace(/\s+/gu, " ")
    if (!replies.some((other) => other.label === label || other.text === reply.text))
      replies.push({ label, text: reply.text })
  }
  return replies
}

/** The live stream precedes durable tool metadata. Stored calls carry their actual execution location. */
export function isQuickReplyToolPart(
  part: UIMessage["parts"][number],
  liveQuickReplies = false,
): part is ChatToolCallPart & { name: typeof SUGGEST_REPLIES_TOOL } {
  if (part.type !== "tool-call" || part.name !== SUGGEST_REPLIES_TOOL) return false
  const saved: ChatToolCallPart = part
  if (saved.executionLocation !== undefined)
    return saved.executionLocation === "server_api" && saved.declaration?.source !== "mcp"
  return (
    liveQuickReplies &&
    saved.applicationPartId === undefined &&
    !webPartMetadata(part).providerExecuted
  )
}

export function canOfferQuickReplies(state: AstralBeamChatState): boolean {
  return (
    state.status === "ready" &&
    state.auth.status === "ready" &&
    state.history === "idle" &&
    !state.olderMessagesLoading &&
    !state.error &&
    !state.usageLimitReached &&
    !state.thread?.writerActive &&
    state.thread?.role !== "viewer" &&
    state.thread?.agentId !== null &&
    state.pendingInteractions.length === 0 &&
    state.submission?.phase !== "failed" &&
    state.submission?.phase !== "refused"
  )
}

/** Uses canonical turn identity so interleaved replies cannot offer an older turn's choices. */
export function collectQuickReplies(messages: readonly UIMessage[]): ChatQuickReplies | undefined {
  const input = messages.findLast((message) => message.role === "user")
  const latest = messages.at(-1)
  const savedInput = input?.metadata?.astralbeam as SavedMessageMetadata | undefined
  const savedLatest = latest?.metadata?.astralbeam as SavedMessageMetadata | undefined
  if (
    !input ||
    savedInput?.turnState !== "completed" ||
    latest?.role !== "assistant" ||
    savedLatest?.state !== "complete" ||
    savedLatest.turnMessageId !== input.id
  )
    return
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.id === input.id) break
    const saved = message.metadata?.astralbeam as SavedMessageMetadata | undefined
    if (message.role !== "assistant" || saved?.turnMessageId !== input.id) continue
    const part = message.parts.findLast((part) => isQuickReplyToolPart(part))
    if (!part) continue
    if (part.resultOutcome !== "succeeded") return
    const output: unknown = part.output
    const replies = readQuickReplies(
      output && typeof output === "object" && "replies" in output ? output.replies : undefined,
    )
    return replies.length ? { messageId: latest.id, replies } : undefined
  }
  return undefined
}

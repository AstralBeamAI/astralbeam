import type { UIMessage } from "@tanstack/ai-client"
import { hasTranscriptContent } from "./messages.ts"
import type { AstralBeamChatState } from "./session.ts"
import type { ChatToolCallPart, SavedMessageMetadata } from "./threads.ts"

const SUGGEST_REPLIES_TOOL = "suggest_replies"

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
  if (!Array.isArray(value) || value.length > 3) return []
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

/** Unknown tool calls also persist as server_api, but have no declared input schema. */
export function isQuickReplyToolPart(
  part: UIMessage["parts"][number],
): part is ChatToolCallPart & { name: typeof SUGGEST_REPLIES_TOOL } {
  if (part.type !== "tool-call" || part.name !== SUGGEST_REPLIES_TOOL) return false
  const saved: ChatToolCallPart = part
  if (saved.executionLocation !== undefined)
    return (
      saved.executionLocation === "server_api" &&
      saved.declaration?.inputSchema !== undefined &&
      saved.declaration.source !== "mcp"
    )
  return saved.metadata?.astralbeamQuickReply === true
}

function completedReplies(part: ChatToolCallPart): readonly QuickReply[] {
  if (part.resultOutcome !== "succeeded") return []
  // Older tool results contain the choices. New results only acknowledge validated arguments.
  let value: unknown = part.output
  if (value === true) {
    try {
      value = JSON.parse(part.arguments)
    } catch {
      return []
    }
  }
  return readQuickReplies(
    value && typeof value === "object" && "replies" in value ? value.replies : undefined,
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
  let messageId: string | undefined
  let replies: readonly QuickReply[] = []
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.id === input.id) break
    const saved = message.metadata?.astralbeam as SavedMessageMetadata | undefined
    if (message.role !== "assistant" || saved?.turnMessageId !== input.id) continue
    for (let i = message.parts.length - 1; i >= 0; i--) {
      const part = message.parts[i]!
      if (isQuickReplyToolPart(part)) {
        if (!replies.length) replies = completedReplies(part)
      } else if (!messageId && hasTranscriptContent(part)) messageId = message.id
      if (messageId && replies.length) return { messageId, replies }
    }
  }
  return undefined
}

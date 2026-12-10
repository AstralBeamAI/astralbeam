import type { UIMessage } from "@tanstack/ai-client"
import { expect, test } from "vitest"
import { collectQuickReplies, isQuickReplyToolPart, readQuickReplies } from "./quick-replies.ts"
import type { ChatToolCallPart } from "./threads.ts"

const reply = { label: "Explain the result", text: "Explain the result in more detail." }
const call: ChatToolCallPart = {
  type: "tool-call",
  name: "suggest_replies",
  id: "native",
  arguments: JSON.stringify({ replies: [reply] }),
  state: "complete",
  resultOutcome: "succeeded",
  executionLocation: "server_api",
  declaration: { inputSchema: {} },
  output: true,
}
const user: UIMessage = {
  id: "input",
  role: "user",
  parts: [],
  metadata: { astralbeam: { turnState: "completed" } },
}
const answer: UIMessage = {
  id: "answer",
  role: "assistant",
  parts: [{ type: "text", content: "The review is complete." }],
  metadata: { astralbeam: { state: "complete", turnMessageId: user.id } },
}
const decision: UIMessage = { ...answer, id: "decision", parts: [call] }

test("a completed turn anchors replies to its final answer", () => {
  expect(collectQuickReplies([user, decision, answer])).toEqual({
    messageId: answer.id,
    replies: [reply],
  })
})

test("trailing tool decisions and empty completions attach replies to the visible answer", () => {
  const failed = { ...call, resultOutcome: "failed" as const }
  const decisions = { ...decision, parts: [call, failed] }
  const empty = { ...answer, id: "final", parts: [] }
  expect(collectQuickReplies([user, answer, decisions, empty])).toEqual({
    messageId: answer.id,
    replies: [reply],
  })
  expect(collectQuickReplies([user, decisions, empty])).toBeUndefined()
})

test.each(["running", "waiting", "interrupted"])(
  "a %s turn hides saved suggestions",
  (turnState) => {
    const unfinished = { ...user, metadata: { astralbeam: { turnState } } }
    expect(collectQuickReplies([unfinished, decision, answer])).toBeUndefined()
  },
)

test("later input and interleaved completions cannot revive older suggestions", () => {
  const newer = { ...user, id: "next-input" }
  const nextAnswer = {
    ...answer,
    id: "next-answer",
    metadata: { astralbeam: { state: "complete", turnMessageId: newer.id } },
  }
  expect(collectQuickReplies([user, decision, answer, newer])).toBeUndefined()
  expect(collectQuickReplies([user, decision, newer, answer])).toBeUndefined()
  expect(collectQuickReplies([user, decision, answer, newer, nextAnswer])).toBeUndefined()
})

test.each([" ", "x".repeat(1_001), "\0"])("invalid reply text hides the whole set", (text) => {
  expect(readQuickReplies([reply, { label: "More", text }])).toEqual([])
})

test("only the platform quick reply tool supplies presentation data", () => {
  const hostCall = { ...call, executionLocation: "browser" }
  const mcpCall = { ...call, declaration: { inputSchema: {}, source: "mcp" } }
  const unknownCall = { ...call, declaration: undefined }
  expect(isQuickReplyToolPart(hostCall)).toBe(false)
  expect(isQuickReplyToolPart(unknownCall)).toBe(false)
  expect(collectQuickReplies([user, { ...decision, parts: [mcpCall] }, answer])).toBeUndefined()
})

test("visually identical labels produce one choice and preserve its draft formatting", () => {
  const text = "Review these tasks:\n\n- First\n- Second"
  expect(
    readQuickReplies([
      { label: "  Review\n tasks", text },
      { label: "Review tasks", text: "List every task." },
    ]),
  ).toEqual([{ label: "Review tasks", text }])
})

test("Unicode reply limits count code points", () => {
  const atLimit = { label: "🙂".repeat(48), text: "🙂".repeat(1_000) }
  expect(readQuickReplies([atLimit])).toEqual([atLimit])
  expect(readQuickReplies([{ ...atLimit, label: atLimit.label + "a" }])).toEqual([])
  expect(readQuickReplies([{ ...atLimit, text: atLimit.text + "a" }])).toEqual([])
})

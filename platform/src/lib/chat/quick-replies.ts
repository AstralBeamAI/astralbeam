import { toolDefinition } from "@tanstack/ai"
import { toolSchema } from "@tanstack/ai-effect"
import { Schema } from "effect"
import { strictParseOptions, toValidationSchema } from "@/lib/schemas"
import type { MessageRecord } from "./threads/threads"

const chatQuickReplyText = Schema.String.check(
  Schema.isPattern(/\S/u),
  Schema.makeFilter((text) => text.isWellFormed() && !text.includes("\0")),
)
const chatQuickReplySchema = Schema.Struct({
  label: chatQuickReplyText.check(Schema.isMaxCodePoints(48)),
  text: chatQuickReplyText.check(Schema.isMaxCodePoints(1_000)),
})
const chatQuickRepliesSchema = Schema.Struct({
  replies: Schema.Array(chatQuickReplySchema).check(Schema.isMinLength(1), Schema.isMaxLength(3)),
})
// The provider needs a closed JSON schema. Effect also rejects strings PostgreSQL cannot store.
const chatQuickRepliesToolSchema = {
  "~standard": {
    ...toolSchema(chatQuickRepliesSchema)["~standard"],
    validate: toValidationSchema(chatQuickRepliesSchema, strictParseOptions)["~standard"].validate,
  },
}

export const chatQuickRepliesTool = toolDefinition({
  name: "suggest_replies",
  description:
    "After completing other work, optionally suggest up to three useful next messages in the user's language and voice. " +
    "Skip acknowledgments and turns without a clear follow-up. Use distinct short labels and complete plain text. " +
    "Selection only fills an editable draft. Never treat it as consent or an answer, include secrets, or repeat the suggestions in prose.",
  inputSchema: chatQuickRepliesToolSchema,
  outputSchema: { type: "boolean" },
}).server(() => true)

/** A saved decision consumes this turn's offer, including when its arguments failed validation. */
export function turnAttemptedQuickReplies(
  history: readonly MessageRecord[],
  inputMessageId: string,
) {
  return history.some(
    (message) =>
      message.turnMessageId === inputMessageId &&
      message.role === "assistant" &&
      message.payload.parts.some(
        (part) =>
          part.type === "tool-call" &&
          part.name === chatQuickRepliesTool.name &&
          part.executionLocation === "server_api" &&
          Schema.is(Schema.JsonObject)(part.declaration) &&
          part.declaration.inputSchema !== undefined &&
          part.declaration.source !== "mcp",
      ),
  )
}

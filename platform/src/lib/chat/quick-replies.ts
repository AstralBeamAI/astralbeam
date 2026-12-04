import { toolDefinition } from "@tanstack/ai"
import { toolSchema } from "@tanstack/ai-effect"
import { Schema } from "effect"
import { strictParseOptions, toValidationSchema } from "@/lib/schemas"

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
    "Offer up to three distinct, relevant next messages in the user's voice. Use short labels and complete plain text. " +
    "Selection only fills an editable draft. Never treat it as consent or an answer, include secrets, or repeat the suggestions in prose.",
  inputSchema: chatQuickRepliesToolSchema,
  outputSchema: chatQuickRepliesToolSchema,
}).server((input) => input)

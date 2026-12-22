import type { QuickReply } from "../../core/quick-replies.ts"
import { TooltipButton } from "./tooltip-button.tsx"

export function QuickReplies({
  replies,
  onSelect,
}: {
  replies: readonly QuickReply[]
  onSelect: (text: string) => void
}) {
  return (
    <div
      data-slot="quick-replies"
      role="group"
      aria-label="Suggested replies"
      className="flex min-w-0 flex-wrap gap-1.5"
    >
      {replies.map((reply) => {
        const preview = reply.label !== reply.text
        return (
          <TooltipButton
            key={reply.text}
            type="button"
            variant="outline"
            size="sm"
            tooltip={preview ? reply.text : undefined}
            tooltipClassName="block max-h-(--available-height) max-w-[min(20rem,var(--available-width))] overflow-y-auto whitespace-pre-wrap wrap-anywhere"
            aria-label={reply.label}
            aria-description={preview ? reply.text : undefined}
            className="h-auto min-h-8 max-w-full min-w-0 justify-start px-2.5 py-1.5 text-xs font-normal any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11"
            onClick={() => onSelect(reply.text)}
          >
            <span dir="auto" className="max-w-56 text-start whitespace-normal wrap-anywhere">
              {reply.label}
            </span>
          </TooltipButton>
        )
      })}
    </div>
  )
}

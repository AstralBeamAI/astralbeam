import { memo, type ReactNode, useEffect, useRef } from "react"
import { normalizeToUIMessage, type UIMessage } from "@tanstack/ai-client"
import { WarningCircleIcon } from "@phosphor-icons/react"
import { Button } from "@/widget/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/widget/components/ui/empty"
import { Marker, MarkerContent, MarkerIcon } from "@/widget/components/ui/marker"
import { Message, MessageContent } from "@/widget/components/ui/message"
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/widget/components/ui/message-scroller"
import { Spinner } from "@/widget/components/ui/spinner"
import { DEFAULT_EMPTY_DESCRIPTION, DEFAULT_EMPTY_HEADLINE } from "../../lib/constants.ts"
import type { WidgetDefinition } from "../../lib/types.ts"
import type { SavedMessageMetadata } from "../../core/threads.ts"
import { hasTranscriptContent } from "../../core/messages.ts"
import type { ChatSubmission } from "../../core/session.ts"
import type { QuestionnaireAnswer } from "../lib/types.ts"
import { AssistantPart } from "./assistant-part.tsx"
import { PartErrorBoundary } from "./part-error-boundary.tsx"
import { UserMessageBody } from "./user-message-body.tsx"

interface ChatTranscriptProps {
  suggestedReplies?: ReactNode
  replyMessageId?: string | undefined
  readOnly?: boolean | undefined
  messages: readonly UIMessage[]
  hidePart?: ((part: UIMessage["parts"][number]) => boolean) | undefined
  submission?: ChatSubmission | undefined
  onRetrySubmission?: (() => Promise<unknown>) | undefined
  /** Name of the host's empty-state slot; when set, it replaces the default empty state. */
  emptySlot?: string | undefined
  /** Headline of the empty transcript; defaults to `DEFAULT_EMPTY_HEADLINE`. */
  emptyHeadline?: string | undefined
  /** Subtitle of the empty transcript; defaults to `DEFAULT_EMPTY_DESCRIPTION`. */
  emptyDescription?: string | undefined
  widgets: Record<string, WidgetDefinition>
  /** Transcript labels for tools that declared a title, keyed by tool name. */
  toolTitles: Record<string, string>
  serverToolTitles?: Readonly<Record<string, string>> | undefined
  streaming?: boolean | undefined
  activeSlots: ReadonlyMap<string, string>
  interactiveToolIds: ReadonlySet<string>
  currentTenantUserId?: string | undefined
  hasOlder: boolean
  loadingHistory?: boolean | undefined
  loadingOlder: boolean
  onLoadOlder: () => Promise<void>
  isBusy: boolean
  preparingContext?: boolean
  /** The stream is busy but nothing visible has progressed yet; shows the "Thinking…" marker. */
  awaitingReply: boolean
  onQuestionnaireAnswers: (toolCallId: string, answers: QuestionnaireAnswer[]) => void
}

// The latest turn is always on screen, so it skips the deferred 10rem placeholder that makes new
// items blink for a frame. History keeps `content-visibility: auto`.
const LATEST_TURN = "[content-visibility:visible]"

// The latest turn only grows: a reply mounts with its first visible content, behind the Thinking
// marker until then. Saved interrupted and draft replies show a marker, so they count as content.
const hasVisibleContent = (message: UIMessage, hidePart: ChatTranscriptProps["hidePart"]) => {
  const saved = message.metadata?.astralbeam as SavedMessageMetadata | undefined
  return (
    message.role !== "assistant" ||
    saved?.state === "interrupted" ||
    saved?.state === "draft" ||
    message.parts.some((part) => hasTranscriptContent(part) && !hidePart?.(part))
  )
}

// Memoized so a streamed chunk re-renders only the message it changed.
const TranscriptMessage = memo(function TranscriptMessage({
  message,
  hidePart,
  suggestedReplies,
  streaming,
  readOnly,
  latestTurn,
  currentTenantUserId,
  widgets,
  toolTitles,
  serverToolTitles,
  activeSlots,
  interactiveToolIds,
  onQuestionnaireAnswers,
  onRetrySubmission,
}: Pick<
  ChatTranscriptProps,
  | "currentTenantUserId"
  | "widgets"
  | "toolTitles"
  | "serverToolTitles"
  | "activeSlots"
  | "interactiveToolIds"
  | "onQuestionnaireAnswers"
  | "onRetrySubmission"
  | "suggestedReplies"
  | "hidePart"
> & { message: UIMessage; streaming: boolean; readOnly: boolean; latestTurn: boolean }) {
  const saved = message.metadata?.astralbeam as SavedMessageMetadata | undefined
  const parts = hidePart ? message.parts.filter((part) => !hidePart(part)) : message.parts
  const active =
    streaming && !readOnly && message.role === "assistant" && saved?.state !== "interrupted"
  const anotherParticipant =
    message.role === "user" &&
    currentTenantUserId !== undefined &&
    saved?.authorTenantUserId != null &&
    saved.authorTenantUserId !== currentTenantUserId
  return (
    <MessageScrollerItem messageId={message.id} className={latestTurn ? LATEST_TURN : undefined}>
      <Message align={message.role === "user" && !anotherParticipant ? "end" : "start"}>
        <MessageContent className="gap-1">
          {anotherParticipant && <span className="text-xs text-muted-foreground">Participant</span>}
          {message.role === "user" ? (
            <UserMessageBody message={message} />
          ) : (
            parts.map((part, partIndex) => (
              <PartErrorBoundary key={part.type === "tool-call" ? part.id : partIndex}>
                <AssistantPart
                  readOnly={readOnly}
                  part={part}
                  widgets={widgets}
                  toolTitles={toolTitles}
                  serverToolTitles={serverToolTitles}
                  streaming={active && (part.type !== "thinking" || partIndex === parts.length - 1)}
                  activeSlots={activeSlots}
                  interactiveToolIds={interactiveToolIds}
                  interrupted={saved?.state === "interrupted"}
                  onQuestionnaireAnswers={onQuestionnaireAnswers}
                />
              </PartErrorBoundary>
            ))
          )}
          {onRetrySubmission && (
            <div className="flex flex-wrap items-center justify-end gap-x-2 text-xs">
              <span role="alert" className="text-destructive">
                Couldn’t confirm delivery.
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                className="any-pointer-coarse:min-h-8"
                onClick={() => void onRetrySubmission()}
              >
                Retry
              </Button>
            </div>
          )}
          {message.role === "assistant" && saved?.state === "interrupted" && (
            <Marker>
              <MarkerIcon>
                <WarningCircleIcon />
              </MarkerIcon>
              <MarkerContent>
                Response interrupted. The saved content may be incomplete.
              </MarkerContent>
            </Marker>
          )}
          {message.role === "assistant" && saved?.state === "draft" && (
            <Marker role="status">
              <MarkerIcon>{active ? <Spinner /> : <WarningCircleIcon />}</MarkerIcon>
              <MarkerContent>
                {active
                  ? "Response in progress."
                  : "Saved partial response. Completion has not been recorded."}
              </MarkerContent>
            </Marker>
          )}
        </MessageContent>
      </Message>
      {suggestedReplies && <div className="mt-3">{suggestedReplies}</div>}
    </MessageScrollerItem>
  )
})

export function ChatTranscript({
  suggestedReplies,
  replyMessageId,
  readOnly = false,
  messages,
  hidePart,
  submission,
  onRetrySubmission,
  emptySlot,
  emptyHeadline,
  emptyDescription,
  widgets,
  toolTitles,
  serverToolTitles,
  streaming = false,
  activeSlots,
  interactiveToolIds,
  currentTenantUserId,
  hasOlder,
  loadingHistory = false,
  loadingOlder,
  onLoadOlder,
  isBusy,
  awaitingReply,
  preparingContext = false,
  onQuestionnaireAnswers,
}: ChatTranscriptProps) {
  const loadingEarlier = useRef(false)
  const viewport = useRef<HTMLDivElement>(null)
  const automaticPage = useRef<readonly UIMessage[] | undefined>(undefined)
  useEffect(() => {
    const element = viewport.current
    if (!element || !hasOlder || loadingOlder || loadingHistory) return
    const loadEarlier = (event?: Event) => {
      if (element.scrollTop > 100 || loadingEarlier.current) return
      if (!event && automaticPage.current === messages) return
      automaticPage.current = messages
      loadingEarlier.current = true
      void onLoadOlder().finally(() => {
        loadingEarlier.current = false
      })
    }
    // Check after scroll restoration. Retry a failed page only on another scroll or history update.
    const frame = requestAnimationFrame(() => loadEarlier())
    element.addEventListener("scroll", loadEarlier)
    return () => {
      cancelAnimationFrame(frame)
      element.removeEventListener("scroll", loadEarlier)
    }
  }, [hasOlder, loadingOlder, loadingHistory, messages, onLoadOlder])
  let shown = messages.filter((message) => hasVisibleContent(message, hidePart))
  let failedMessage: UIMessage | undefined
  if (submission) {
    // Use the exact submission identity. Another tab can send the same text and files.
    const isOptimistic = (message: UIMessage) =>
      message.metadata?.astralbeamSubmissionId === submission.id
    const saved = shown.findLast((message) => {
      const metadata = message.metadata?.astralbeam as SavedMessageMetadata | undefined
      return (
        message.role === "user" &&
        metadata?.clientMessageId === submission.id &&
        metadata.authorTenantUserId === currentTenantUserId
      )
    })
    const local = shown.findLast(isOptimistic)
    const target = saved ?? local
    if (local) shown = shown.filter((message) => message === target || !isOptimistic(message))
    if (submission.phase === "failed" && currentTenantUserId && !readOnly) {
      failedMessage =
        target ??
        normalizeToUIMessage(
          {
            role: "user",
            content:
              typeof submission.content === "string"
                ? submission.content
                : submission.content.content,
          },
          () => submission.id,
        )
      if (!target) shown.push(failedMessage)
    }
  }
  const turnStart = shown.findLastIndex((message) => message.role === "user")
  if (loadingHistory && messages.length === 0) {
    return (
      <div
        role="status"
        className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
      >
        <Spinner /> Loading conversation…
      </div>
    )
  }
  if (messages.length === 0 && !failedMessage && !hasOlder) {
    if (emptySlot) {
      // The host's own empty state; the wrapper gives the projected content the full height.
      return (
        <div className="h-full overflow-y-auto">
          <slot name={emptySlot} />
        </div>
      )
    }
    return (
      <Empty className="h-full justify-center-safe overflow-y-auto">
        <EmptyHeader>
          <EmptyTitle>{emptyHeadline ?? DEFAULT_EMPTY_HEADLINE}</EmptyTitle>
          <EmptyDescription>{emptyDescription ?? DEFAULT_EMPTY_DESCRIPTION}</EmptyDescription>
        </EmptyHeader>
        {suggestedReplies}
      </Empty>
    )
  }
  return (
    /* autoScroll with no scroll anchors keeps the newest content at the bottom. The
     * alternative, anchoring each user message to the top, grows a spacer sized to make
     * that scroll position reachable, which reads as dead space whenever the reply is
     * shorter than the viewport — common in a narrow sidebar. */
    <MessageScrollerProvider autoScroll={!readOnly}>
      <MessageScroller className="h-full">
        {loadingOlder && (
          <div
            className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
            role="status"
          >
            <span className="flex items-center gap-2 rounded-md bg-background px-3 py-1 text-sm text-muted-foreground shadow-sm">
              <Spinner />
              Loading earlier messages…
            </span>
          </div>
        )}
        <MessageScrollerViewport preserveScrollOnPrepend ref={viewport}>
          <MessageScrollerContent aria-busy={isBusy} className="gap-3 px-(--card-spacing) py-2">
            {shown.map((message, index) => (
              <TranscriptMessage
                key={message.id}
                message={message}
                hidePart={hidePart}
                suggestedReplies={message.id === replyMessageId ? suggestedReplies : undefined}
                latestTurn={index >= turnStart}
                streaming={streaming && message === messages.at(-1)}
                readOnly={readOnly}
                currentTenantUserId={currentTenantUserId}
                widgets={widgets}
                toolTitles={toolTitles}
                serverToolTitles={serverToolTitles}
                activeSlots={activeSlots}
                interactiveToolIds={interactiveToolIds}
                onQuestionnaireAnswers={onQuestionnaireAnswers}
                onRetrySubmission={message === failedMessage ? onRetrySubmission : undefined}
              />
            ))}
            {(awaitingReply || preparingContext) && (
              <MessageScrollerItem messageId="astralbeam-thinking" className={LATEST_TURN}>
                <Marker role="status">
                  <MarkerIcon>
                    <Spinner />
                  </MarkerIcon>
                  <MarkerContent className="shimmer">
                    {preparingContext ? "Summarizing earlier messages…" : "Thinking…"}
                  </MarkerContent>
                </Marker>
              </MessageScrollerItem>
            )}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
    </MessageScrollerProvider>
  )
}

import {
  ChatClient,
  type ChatClientSnapshot,
  type ChatClientState,
  type ConnectionAdapter,
  fetchServerSentEvents,
  type MultimodalContent,
  type UIMessage,
} from "@tanstack/ai-client"
import { EventType, type StreamChunk } from "@tanstack/ai/client"
import {
  type CHAT_SESSION_OPTION_KEYS,
  DEFAULT_API_URL,
  DEFAULT_CHAT_AUTH_TOKEN_URL,
} from "../lib/constants.ts"
import {
  createChatThread,
  deleteChatThread,
  type GetThreadAttachmentParams,
  getChatConfig,
  uploadChatFile,
  type UploadedChatFile,
  type ChatConfigurationCapabilities,
  type ChatHistoryPageEncodedMessagesItem,
  getResolveChatToolResultUrl,
  getRunChatUrl,
  listChatThreads,
  updateChatThread,
  personalMcpGetCatalog,
} from "../api/generated/api.ts"
import {
  astralBeamChatFetch,
  isAstralBeamApiError,
  resolveApiUrl,
  type JwtOptions,
} from "../api/api.ts"
import { createDebugLogger } from "../lib/debug.ts"
import {
  chatDraftIdentity,
  type PendingSubmission,
  type PendingSubmissionScope,
  storedPendingSubmission,
  storedThreadAttachments,
  storedThreadDraft,
} from "../lib/drafts.ts"
import type { MountAstralBeamChatOptions } from "../lib/types.ts"
import { buildAgentTools, HOST_TOOL_NOT_EXECUTED, type WidgetDeclaration } from "./agent-tools.ts"
import {
  buildBrowserSandboxTools,
  readBrowserSandboxAttachments,
  resetBrowserSandboxTools,
  type BrowserSandboxTools,
} from "./browser-sandbox-tools.ts"
import {
  authenticationIdentity,
  authenticationState,
  type ChatAuthenticationState,
  createChatAuthentication,
  disposeChatAuthentication,
  fetchAuthenticatedChat,
  getValidChatAuthToken,
  subscribeAuthentication,
  updateAuthentication,
} from "./auth.ts"
import { startAuthentication } from "./auth-lifecycle.ts"
import {
  manageMcpConnection,
  authorizeMcpConnection,
  type McpCatalog,
  type McpConnectionOperation,
} from "./mcp.ts"
import { isSettledToolCall } from "./messages.ts"
import { webPartMetadata } from "./web.ts"
import {
  ASK_QUESTIONNAIRE_TOOL,
  BROWSER_SANDBOX_FILES_EVENT,
  RENDER_WIDGET_TOOL,
  SANDBOX_STATUS_EVENT,
  COMPACTION_STARTED_EVENT,
  COMPACTION_ENDED_EVENT,
  SANDBOX_RUN_JAVASCRIPT_TOOL,
  USAGE_LIMIT_REACHED_EVENT,
} from "./protocol.ts"
import { collectSandboxActivity, SANDBOX_TOOLS } from "./sandbox.ts"
import {
  canOfferQuickReplies,
  collectQuickReplies,
  type ChatQuickReplies,
} from "./quick-replies.ts"
import { resolveHostTool, validateParameters } from "./schema.ts"
import type {
  RenderWidgetInput,
  SandboxActivity,
  SandboxCommandRun,
  SandboxStatus,
} from "./types.ts"
import {
  type ChatThread,
  type ChatMessage,
  type ChatPendingInteraction,
  type ChatToolCallPart,
  chatPlacementKey,
  threadFromRecord,
  newUuid,
  loadThreadFile,
  readAttachmentData,
  loadThreadMessages,
  projectThreadMessages,
  savedToolCallId,
  selectedThread,
} from "./threads.ts"

const HISTORY_FAILED = "Refresh this conversation or start a new one before sending."
const UNCONFIRMED_SEND = "This message may not have been sent. Retry to send it."
const EXPIRED_RETRY =
  "This message could not be confirmed within 24 hours. Check the saved conversation before sending it again."
const ADMISSION_REPLAY_MS = 24 * 60 * 60 * 1_000

/** A widget render the agent requested, handed to the host's `onRenderWidget`. */
export interface WidgetRenderRequest {
  widget: string
  props: Record<string, unknown>
  /** Keys the render: a repeat of the same call replaces its own render, not another's. */
  toolCallId: string
  /**
   * Drops this session's copy of the render's cleanup, for a host that disposed the render itself;
   * without it the cleanup — and the DOM it captures — is held until the next reset.
   */
  release: () => void
}

/**
 * Mirrors of the underlying chat client's stream lifecycle, for a consumer that logs or traces the
 * raw run; the drop-in widget passes its debug console logger here.
 */
export interface ChatStreamCallbacks {
  onChunk?: ((chunk: StreamChunk) => void) | undefined
  onResponse?: ((response?: Response) => void) | undefined
  onFinish?: ((message: UIMessage) => void) | undefined
  onError?: ((error: Error) => void) | undefined
}

export interface ChatSubmissionCallbacks {
  /** Identifies the conversation before its input is sent, including a newly created chat. */
  onThreadReady?: ((threadId: string) => void) | undefined
  /** Called once after the server acknowledges input, before generation finishes. */
  onAccepted?: (() => void) | undefined
  /** @internal Identifies only the widget's submitted draft attachments during reload recovery. */
  draftFileIds?: readonly string[] | undefined
}

/**
 * The transport and tool options of the drop-in widget, minus everything about its UI, plus this
 * session's own rendering hooks. The shared options are documented on `MountAstralBeamChatOptions`.
 */
export interface AstralBeamChatCoreOptions extends Pick<
  MountAstralBeamChatOptions,
  (typeof CHAT_SESSION_OPTION_KEYS)[number]
> {
  /** Widgets declared to the agent, without a `render`; `onRenderWidget` is asked to draw them. */
  widgets?: Record<string, WidgetDeclaration> | undefined
  /** Draws an agent-requested widget however the host wants; may return a cleanup. */
  onRenderWidget?: ((request: WidgetRenderRequest) => (() => void) | void) | undefined
  /** Stream lifecycle callbacks, read per event so they follow an update. */
  streamCallbacks?: ChatStreamCallbacks | undefined
}

interface ChatView {
  widgets: AstralBeamChatCoreOptions["widgets"]
  onRenderWidget: NonNullable<AstralBeamChatCoreOptions["onRenderWidget"]>
  onReset: () => void
}

// Every option this session reads per request, so a consumer that watches option changes (the
// React hook) cannot forget one: a missing or unknown key fails the typecheck below.
export const CORE_OPTION_KEYS = Object.keys({
  agentId: true,
  threadId: true,
  placementKey: true,
  apiUrl: true,
  fetchAstralBeamToken: true,
  tools: true,
  widgets: true,
  onRenderWidget: true,
  streamCallbacks: true,
  debug: true,
  quickReplies: true,
} satisfies Record<keyof AstralBeamChatCoreOptions, true>) as ReadonlyArray<
  keyof AstralBeamChatCoreOptions
>

/** One tool as declared to the agent: its name, and the `metadata.title` that labels it. */
export interface AgentToolInfo {
  name: string
  title: string | undefined
}

function sameAgentTools(
  current: readonly AgentToolInfo[],
  next: readonly AgentToolInfo[],
): boolean {
  return (
    current.length === next.length &&
    current.every(
      (tool, index) => tool.name === next[index]?.name && tool.title === next[index]?.title,
    )
  )
}

/**
 * One send and its outcome in the selected conversation. `failed` means the server may have
 * accepted it, so only `retry()` can resend it. `refused` means it was not accepted.
 */
export interface ChatSubmission {
  id: string
  content: string | MultimodalContent
  phase: "submitting" | "accepted" | "failed" | "refused"
  error?: Error | undefined
  /** The server's replay window has closed and this delivery cannot be safely retried. */
  retryExpired?: true
}

export interface AstralBeamChatState {
  messages: ChatClientSnapshot["messages"]
  /** Suggestions from the latest durably completed turn. Selection only fills a UI draft. */
  quickReplies: ChatQuickReplies | undefined
  /** The run status: "ready", "submitted", "streaming", or "error". */
  status: ChatClientState
  /** The latest failure outside a submission, such as history loading or a failed reply. */
  error: Error | undefined
  auth: ChatAuthenticationState
  /** What the resolved agent grants; the UI should render only that. */
  capabilities: ChatConfigurationCapabilities
  /** The tool set currently declared to the agent, in declaration order. */
  serverToolTitles?: Readonly<Record<string, string>>
  unavailableMcpConnections?: readonly string[]
  agentTools: readonly AgentToolInfo[]
  preparingContext: boolean
  sandboxStatus: SandboxStatus | undefined
  /** The usage limit that ended the last run, by display name, until another run starts. */
  usageLimitReached: { name: string; resetsAt: string } | undefined
  sandbox: SandboxActivity
  thread: ChatThread | undefined
  /** Saved history: `loading` has nothing to show yet, `refreshing` reloads behind the transcript. */
  history: "idle" | "loading" | "refreshing" | "failed"
  messagesCursor: string | undefined
  olderMessagesLoading: boolean
  submission: ChatSubmission | undefined
  activeToolCallIds: readonly string[]
  pendingInteractions: readonly ChatPendingInteraction[]
}

export interface AstralBeamChatCore {
  /** Start browser side effects after a React commit. Vanilla sessions start automatically. */
  start: () => void
  getState: () => AstralBeamChatState
  /** @internal Configuration read by adapters for persistence and sizing. */
  getOptions: () => Readonly<AstralBeamChatCoreOptions>
  /** @internal Binds one interactive view without transferring session ownership. */
  attachView: (view: ChatView) => { update: (view: ChatView) => void; dispose: () => void }
  /** Notifies on every state change; returns the unsubscribe. */
  subscribe: (listener: () => void) => () => void
  /**
   * Merges option changes into the session and applies them in place, keeping the transcript and
   * the chat session. Only the keys given are replaced.
   */
  updateOptions: (options: Partial<AstralBeamChatCoreOptions>) => void
  /**
   * Sends a message as the new `submission`, persisting it before generation begins. Resolves with
   * the attempt's outcome. A `refused` one, including an attempt the session declined, returns its
   * content to the caller.
   */
  sendMessage: (
    content: string | MultimodalContent,
    callbacks?: ChatSubmissionCallbacks,
  ) => Promise<ChatSubmission>
  /** Resends a `failed` submission with its original key and callbacks, resolving its outcome. */
  retry: () => Promise<ChatSubmission | undefined>
  /** Resolves a client tool call the host executed itself (a questionnaire, an approval). */
  addToolResult: ChatClient["addToolResult"]
  /** Stops the in-flight generation; the transcript keeps what already streamed. */
  stop: () => void
  /** Mints a fresh chat auth token, ignoring the cached one; for a retry after a failure. */
  retryAuthentication: () => void
  /** Refreshes saved history and retries delivery of retained tool results. */
  reload: () => Promise<void>
  /** Starts an empty conversation and disposes widget renders, preserving any saved chat. */
  reset: () => void
  /** Searches all authorized conversation titles using server pagination. */
  searchThreads: (
    q?: string,
    cursor?: string,
    signal?: AbortSignal,
  ) => Promise<{ items: ChatThread[]; page_after: string | null }>
  /** Loads saved history before accepting another send. */
  openThread: (id: string) => Promise<void>
  renameThread: (title: string) => Promise<boolean>
  /** Deletes a listed conversation, the selected one by default; resolves whether it succeeded. */
  deleteThread: (thread?: ChatThread) => Promise<boolean>
  refreshThread: () => Promise<void>
  loadOlderMessages: () => Promise<void>
  abandonToolCall: (toolCallId: string) => Promise<void>
  uploadAttachment: (file: {
    data: string | Promise<string>
    filename: string
    mimeType: string
  }) => Promise<UploadedChatFile>
  getThreadAttachment: (
    params: GetThreadAttachmentParams,
    options?: { preview?: boolean },
  ) => Promise<Blob>
  getMcpCatalog: () => Promise<McpCatalog>
  manageMcpConnection: (operation: McpConnectionOperation) => ReturnType<typeof manageMcpConnection>
  authorizeMcpConnection: (input: Parameters<typeof authorizeMcpConnection>[0]) => Promise<void>
  /** Tears the session down: the connection, authentication, and widget renders. */
  dispose: () => void
}

/**
 * The headless AstralBeam chat session: authentication, transport, the tool protocol, and
 * transcript state, with no markup. The drop-in widget is one consumer; a host that owns its
 * whole UI is another.
 */
export function createAstralBeamChat(
  options: AstralBeamChatCoreOptions,
  deferStart = false,
): AstralBeamChatCore {
  let live: AstralBeamChatCoreOptions = { ...options }
  let debug = createDebugLogger(live.debug)
  const listeners = new Set<() => void>()
  let view: { options: ChatView } | undefined
  const widgetOptions = () => view?.options ?? live
  let state: AstralBeamChatState = {
    messages: [],
    quickReplies: undefined,
    status: "ready",
    error: undefined,
    auth: { status: "loading" },
    capabilities: { attachments: true, browserSandbox: null },
    agentTools: [],
    sandboxStatus: undefined,
    preparingContext: false,
    usageLimitReached: undefined,
    sandbox: { files: [], commands: [] },
    thread: undefined,
    history: "idle",
    messagesCursor: undefined,
    olderMessagesLoading: false,
    submission: undefined,
    activeToolCallIds: [],
    pendingInteractions: [],
  }
  // A delivery record means the request was dispatched and may have reached the server.
  type Submission = ChatSubmission & {
    key: string
    delivery?:
      | (Omit<PendingSubmission, "id" | "key" | "content"> & {
          scope: PendingSubmissionScope | undefined
        })
      | undefined
    callbacks?: ChatSubmissionCallbacks | undefined
    /** Returns interrupted, undispatched input before its pending work unwinds. */
    onRefused?: () => void
  }
  let submission: Submission | undefined
  const submissions = new Map<string, Submission>()
  type ClientAuthority = { client: ChatClient; selection: number }
  type Operation = ClientAuthority & { clientId?: string } & (
      | { kind: "submission"; submission: Submission }
      | { kind: "tool-result" }
    )
  type SubmissionAttempt = Extract<Operation, { kind: "submission" }>
  type HistoryRead = {
    owner: ClientAuthority
    phase: AstralBeamChatState["history"]
    completion: Promise<unknown>
  }
  let historyRead: HistoryRead | undefined
  // The session owns the run status, so a send is "submitted" while its conversation is prepared,
  // and a replaced client's reports never reach it.
  let clientStatus: ChatClientState = "ready"
  let operation: Operation | undefined
  const repliesByMessages = new WeakMap<
    AstralBeamChatState["messages"],
    ChatQuickReplies | undefined
  >()
  const update = (next: Partial<AstralBeamChatState>) => {
    const status =
      operation || submission?.phase === "submitting"
        ? clientStatus === "streaming" || state.status === "streaming"
          ? "streaming"
          : "submitted"
        : clientStatus
    state = { ...state, ...next, status, history: historyRead?.phase ?? "idle" }
    if (live.quickReplies === true && canOfferQuickReplies(state)) {
      if (!repliesByMessages.has(state.messages))
        repliesByMessages.set(state.messages, collectQuickReplies(state.messages))
      state.quickReplies = repliesByMessages.get(state.messages)
    } else state.quickReplies = undefined
    for (const listener of listeners) listener()
  }
  const currentAuthority = (owner: ClientAuthority) =>
    owner.client === client && owner.selection === selectionGeneration
  const currentOperation = (owner: Operation) => operation === owner && currentAuthority(owner)
  // Only the current owner releases dispatch after native cleanup and reconciliation.
  const finishOperation = (owner: Operation) => {
    if (!currentOperation(owner)) return
    operation = undefined
    update({})
  }
  const retryExpired = (delivery: Submission["delivery"]) =>
    delivery !== undefined && Date.now() - delivery.dispatchedAt >= ADMISSION_REPLAY_MS
  const project = ({ id, content, phase, error, delivery }: Submission): ChatSubmission => ({
    id,
    content,
    phase,
    ...(error ? { error } : {}),
    ...(phase === "failed" && retryExpired(delivery) ? { retryExpired: true } : {}),
  })
  // Only these moves are legal, so a late report cannot reopen a settled send.
  const nextPhases: Record<ChatSubmission["phase"], readonly ChatSubmission["phase"][]> = {
    submitting: ["accepted", "failed", "refused"],
    failed: ["submitting", "accepted"],
    accepted: [],
    refused: [],
  }
  const settle = (sent: Submission, phase: ChatSubmission["phase"], error?: Error) => {
    if (!nextPhases[sent.phase].includes(phase)) return false
    sent.phase = phase
    sent.error = error
    if (sent === submission) update({ submission: project(sent) })
    return true
  }
  // A delivery attempt acts only while it is the session's submission and its current attempt, and
  // it continues dispatching only while that send is still submitting.
  const currentAttempt = (attempt: SubmissionAttempt) =>
    attempt.submission === submission && currentOperation(attempt)
  const ownsAttempt = (attempt: SubmissionAttempt) =>
    currentAttempt(attempt) && attempt.submission.phase === "submitting"
  // A dispatched send may have reached the server, so it keeps Retry. Otherwise it was not sent.
  const endUnaccepted = (sent: Submission, error?: Error) =>
    sent.delivery
      ? settle(sent, "failed", error ?? new Error(UNCONFIRMED_SEND))
      : settle(sent, "refused", error)
  // Every owner change settles the send before dropping it, so no orphan keeps submitting.
  const releaseSubmission = (reason: string) => {
    const released = submission
    if (released?.phase === "submitting")
      endUnaccepted(released, released.delivery ? undefined : new Error(reason))
    if (released?.phase === "refused") released.onRefused?.()
    submission = undefined
    return released
  }

  const authentication = createChatAuthentication({
    apiUrl: live.apiUrl,
    scope: "tenant",
    fetchAstralBeamToken: live.fetchAstralBeamToken ?? { url: DEFAULT_CHAT_AUTH_TOKEN_URL },
  })
  let stopAuthentication: (() => void) | undefined
  let unsubscribeAuthentication: (() => void) | undefined
  let identity: string | undefined
  const pendingScope = (threadId: string): PendingSubmissionScope | undefined => {
    const auth = authenticationState(authentication)
    if (auth.status !== "ready") return
    return {
      apiUrl: live.apiUrl ?? DEFAULT_API_URL,
      identity: chatDraftIdentity(authenticationIdentity(auth.currentUser), live),
      threadId,
    }
  }
  const recoverSubmission = (threadId: string): Submission | undefined => {
    const scope = pendingScope(threadId)
    const pending = scope && storedPendingSubmission(scope)
    if (!scope || !pending) return
    const { id, key, content, ...dispatch } = pending
    const delivery = { ...dispatch, scope }
    return {
      id,
      key,
      content,
      phase: "failed",
      error: new Error(retryExpired(delivery) ? EXPIRED_RETRY : UNCONFIRMED_SEND),
      delivery,
    }
  }
  let started = false
  let selectionGeneration = 0
  let toolExecutionGeneration = 0
  const waitForHistory = async (owner: ClientAuthority) => {
    while (currentAuthority(owner)) {
      const read = historyRead
      try {
        await read?.completion
      } catch (error) {
        if (read === historyRead) throw error
      }
      if (read === historyRead) return
    }
  }
  const waitToDispatch = async (attempt: SubmissionAttempt) => {
    await waitForHistory(attempt).catch(() => undefined)
    if (!ownsAttempt(attempt)) return false
    if (state.history === "failed") throw new Error(HISTORY_FAILED)
    return true
  }
  let requestController = new AbortController()
  let threadKey: string | undefined
  let startWithNewThread = false
  let threadRecords: Awaited<ReturnType<typeof loadThreadMessages>>["messages"] = []
  type MessagePresentation = {
    attachmentParts?: ChatMessage["parts"]
    renderIds?: ReadonlyMap<string, string>
  }
  const messagePresentation = new Map<string, MessagePresentation>()
  let presentationVersion = 0
  let projectedMessages = new WeakMap<
    ChatMessage,
    { presentation: MessagePresentation | undefined; message: ChatMessage }
  >()
  const rememberAttachments = (messages: readonly ChatMessage[]) => {
    for (const message of messages) {
      // Accepted user content is immutable. Keep its saved download parts across model snapshots.
      if (
        message.role !== "user" ||
        messagePresentation.get(message.id)?.attachmentParts ||
        !message.parts.some((part) => "fileId" in part)
      )
        continue
      const parts = message.parts.map((part) => Object.freeze({ ...part }))
      Object.freeze(parts)
      messagePresentation.set(message.id, {
        ...messagePresentation.get(message.id),
        attachmentParts: parts,
      })
      presentationVersion++
    }
  }
  const clientId = newUuid()
  const clearAcceptedDraft = (sent: Submission) => {
    if (!sent.delivery?.scope) return
    const { scope, draftFileIds } = sent.delivery
    const clear = () => storedPendingSubmission(scope, { clearKey: sent.key })
    if (draftFileIds) storedThreadDraft(scope.apiUrl, scope.identity, scope.threadId, "", "sent")
    if (!draftFileIds?.length) return void clear()
    const submitted = new Set(draftFileIds)
    // Keep recovery until the accepted files are removed from the editable draft.
    void storedThreadAttachments({
      ...scope,
      update: (files) => files.filter((file) => !submitted.has(file.id)),
    }).then(clear, (error: unknown) =>
      debug?.("error", "Accepted draft files could not be cleared", error),
    )
  }
  const acceptSubmission = () => {
    const sent = submission
    if (!sent || !settle(sent, "accepted")) return
    clearAcceptedDraft(sent)
    if (state.thread) update({ thread: { ...state.thread, hasMessages: true } })
    sent.callbacks?.onAccepted?.()
  }
  const replaceAcceptedMessage = (record: ChatHistoryPageEncodedMessagesItem) => {
    const messages = [...client.getSnapshot().messages]
    const index = messages.findLastIndex(
      (message) =>
        message.role === "user" && message.metadata?.astralbeamSubmissionId === submission?.id,
    )
    if (index !== -1) {
      const accepted = projectThreadMessages([record])[0]!
      if (messages.some((message, other) => other !== index && message.id === record.id))
        messages.splice(index, 1)
      else messages[index] = accepted
      rememberAttachments([accepted])
      client.setMessagesManually(messages)
      if (unsubscribeSnapshot) observeSnapshot()
    }
  }
  const liveToolCalls = new Set<string>()
  const liveToolMessageIds = new Map<string, string>()
  const historicalToolIds = new Map<string, Map<string, string>>()
  type ToolResult = {
    outcome: "succeeded" | "failed" | "skipped" | "unknown"
    output: unknown
    clientId?: string | undefined
  }
  let toolResults = new Map<string, ToolResult>()
  const threadToolResults = new Map<string, typeof toolResults>()
  const toolResultKey = (id: string, messageId = liveToolMessageIds.get(id)) =>
    messageId ? `live:${messageId}:${id}` : id
  const retainToolResults = (history: Awaited<ReturnType<typeof loadThreadMessages>>) => {
    const retained: typeof toolResults = new Map()
    for (const pending of history.pending_interactions) {
      const nativeKey = toolResultKey(pending.tool_call_id, pending.source_message_id)
      const savedKey = savedToolCallId(
        pending.source_message_id,
        pending.source_part_id,
        pending.response_target_id,
      )
      const result = toolResults.get(nativeKey) ?? toolResults.get(savedKey)
      if (!result) continue
      retained.set(savedKey, result)
      if (liveToolMessageIds.get(pending.tool_call_id) === pending.source_message_id)
        retained.set(nativeKey, result)
    }
    toolResults.clear()
    for (const [id, result] of retained) toolResults.set(id, result)
  }

  const notifyError = (error: Error) => {
    if (state.auth.status !== "error" || state.auth.error !== error)
      live.streamCallbacks?.onError?.(error)
  }
  const reportError = (error: unknown) => {
    if (error instanceof Error && error.name === "AbortError") return
    const failure = error instanceof Error ? error : new Error(String(error))
    update({ error: failure })
    notifyError(failure)
  }
  const clearUnavailableMcpConnection = (id: string) => {
    update({
      unavailableMcpConnections:
        state.unavailableMcpConnections?.filter((entry) => entry !== id) ?? [],
    })
  }
  const requestOptions = async (
    conversation = true,
    signal?: AbortSignal,
  ): Promise<JwtOptions & { signal: AbortSignal }> => {
    const generation = selectionGeneration
    const authSignal = authentication.session.abortController.signal
    const token = await getValidChatAuthToken(authentication)
    authSignal.throwIfAborted()
    signal?.throwIfAborted()
    if (conversation && generation !== selectionGeneration)
      throw new DOMException("Conversation changed", "AbortError")
    return {
      apiUrl: authentication.apiUrl,
      astralBeamToken: token,
      cache: "no-store",
      signal: conversation
        ? AbortSignal.any([requestController.signal, authSignal, ...(signal ? [signal] : [])])
        : authSignal,
      fetchClient: (input, init) => fetchAuthenticatedChat({ ...authentication, input, init }),
    }
  }

  const toolGrant = (pending: ChatPendingInteraction) => ({
    source_message_id: pending.sourceMessageId,
    source_part_id: pending.sourcePartId,
    response_target_id: pending.responseTargetId,
  })
  const browserOutput = new Map<string, Pick<SandboxCommandRun, "stdout" | "stderr">>()

  const browserSandbox: BrowserSandboxTools = {
    tools: (id) =>
      id && liveToolCalls.has(id) && state.thread?.role !== "viewer" ? (live.tools ?? {}) : {},
    hydrated: new Set(),
    queue: Promise.resolve(),
    controller: new AbortController(),
    download: async (fileId, signal) => {
      const threadId = state.thread?.id
      if (!threadId) throw new Error("A conversation is required for sandbox attachments")
      const response = await loadThreadFile(
        { threadId, fileId },
        await requestOptions(true, signal),
      )
      return new Uint8Array(await response.arrayBuffer())
    },
    publish: async (bytes, { signal, toolCallId }) => {
      const grantClientId = operation?.clientId ?? clientId
      const threadId = state.thread?.id
      if (!threadId || !toolCallId) throw new Error("A live sandbox tool grant is required")
      const auth = await requestOptions(true, signal)
      const history = await loadThreadMessages(threadId, auth, undefined, liveToolMessageIds)
      const pending = history.pendingInteractions.find((item) => item.toolCallId === toolCallId)
      if (!pending) throw new Error("The sandbox artifact grant is no longer pending")
      const grant = { ...toolGrant(pending), thread_id: threadId, client_id: grantClientId }
      const data = await readAttachmentData(new Blob([new Uint8Array(bytes)]))
      const body = { type: "artifact", grant, data } as const
      auth.signal.throwIfAborted()
      try {
        return await uploadChatFile(body, auth)
      } catch (error) {
        auth.signal.throwIfAborted()
        if (!(error instanceof TypeError) && !(isAstralBeamApiError(error) && error.status >= 500))
          throw error
        return uploadChatFile(body, auth)
      }
    },
    onStatus: (sandboxStatus) => update({ sandboxStatus }),
    onOutput: ({ toolCallId, stream, text }) => {
      const messageId = liveToolMessageIds.get(toolCallId)
      if (!messageId || !liveToolCalls.has(toolCallId)) return
      const key = toolResultKey(toolCallId, messageId)
      const output = browserOutput.get(key) ?? { stdout: "", stderr: "" }
      browserOutput.set(key, { ...output, [stream]: output[stream] + text })
      messagePresentation.set(messageId, { ...messagePresentation.get(messageId) })
      presentationVersion++
      observeSnapshot()
    },
  }
  const resetBrowserSandbox = () => {
    resetBrowserSandboxTools(browserSandbox)
    browserSandbox.manifest = undefined
    if (browserOutput.size) {
      browserOutput.clear()
      projectedMessages = new WeakMap()
      presentationVersion++
      observeSnapshot()
    }
  }
  const browserTools =
    typeof document !== "undefined" &&
    globalThis.isSecureContext !== false &&
    typeof globalThis.crypto?.randomUUID === "function" &&
    globalThis.crypto.subtle &&
    typeof Worker === "function" &&
    typeof WebAssembly !== "undefined" &&
    typeof Promise.withResolvers === "function"
      ? buildBrowserSandboxTools(browserSandbox)
      : null
  const currentHostTools = () => {
    const tools = { ...live.tools }
    for (const name of SANDBOX_TOOLS) delete tools[name]
    return state.capabilities.browserSandbox ? { ...tools, ...browserTools } : tools
  }

  // Resolve the selected agent before dispatch so every advertised browser tool can execute.
  // Generation-checked, so a slower response for a superseded agent or API base is dropped
  // instead of overwriting the grant resolved for the current one.
  let capabilitiesGeneration = 0
  let capabilitiesResolved = false
  let capabilityIdentity: string | undefined
  const resolveCapabilities = async () => {
    const generation = ++capabilitiesGeneration
    capabilitiesResolved = false
    const selection = selectionGeneration
    const agentId = state.thread ? state.thread.agentId : live.agentId
    const current = () => generation === capabilitiesGeneration && selection === selectionGeneration
    let attachments = agentId === null ? false : state.capabilities.attachments
    let browserSandbox: ChatConfigurationCapabilities["browserSandbox"] = null
    try {
      if (agentId !== null) {
        const auth = await requestOptions()
        if (!current()) return false
        const { capabilities } = await getChatConfig(agentId ? { agentId } : {}, auth)
        if (!current()) return false
        attachments = capabilities?.attachments !== false
        if (browserTools && capabilities?.browserSandbox === "javascript")
          browserSandbox = "javascript"
        capabilitiesResolved = true
      }
    } catch (error) {
      if (!current()) return false
      debug?.("error", "agent capabilities could not be resolved", error)
    }
    if (!browserSandbox) resetBrowserSandbox()
    update({ capabilities: { attachments, browserSandbox } })
    client.updateOptions({ tools: declareTools() })
    return capabilitiesResolved
  }

  // Live widget renders, keyed per tool call like the styled widget's, so a repeated call
  // replaces its own render and a reset disposes them all.
  const renderCleanups = new Map<string, () => void>()
  const restoredWidgets = new Set<string>()
  const restoringWidgets = new Set<string>()
  let renderGeneration = 0
  const disposeRenders = () => {
    renderGeneration++
    for (const cleanup of renderCleanups.values()) cleanup()
    renderCleanups.clear()
    restoredWidgets.clear()
    restoringWidgets.clear()
  }
  const renderWidget = async (
    input: RenderWidgetInput,
    toolCallId: string,
  ): Promise<{ widget: string; rendered: boolean }> => {
    if (!widgetOptions().onRenderWidget) return { widget: input.widget, rendered: false }
    const generation = selectionGeneration
    const rendering = renderGeneration
    const widgets = widgetOptions().widgets ?? {}
    if (!Object.hasOwn(widgets, input.widget)) {
      throw new Error(`Unknown widget "${input.widget}"`)
    }
    const declaration = widgets[input.widget]
    const validated = await validateParameters(declaration?.parameters, input.props ?? {})
    if (
      generation !== selectionGeneration ||
      rendering !== renderGeneration ||
      state.thread?.role === "viewer"
    )
      return { widget: input.widget, rendered: false }
    if (declaration !== widgetOptions().widgets?.[input.widget])
      return renderWidget(input, toolCallId)
    if (validated == null) {
      throw new Error(`Props for widget "${input.widget}" failed validation`)
    }
    const onRenderWidget = widgetOptions().onRenderWidget
    if (!onRenderWidget) return { widget: input.widget, rendered: false }
    renderCleanups.get(toolCallId)?.()
    renderCleanups.delete(toolCallId)
    // Compared by identity, so a late release cannot forget the cleanup of a newer render that
    // has meanwhile taken over the same tool call.
    let registered: (() => void) | undefined
    const release = () => {
      if (renderCleanups.get(toolCallId) === registered) renderCleanups.delete(toolCallId)
    }
    const cleanup = onRenderWidget({
      widget: input.widget,
      props: validated,
      toolCallId,
      release,
    })
    if (cleanup) {
      registered = cleanup
      renderCleanups.set(toolCallId, cleanup)
    }
    restoredWidgets.add(toolCallId)
    return { widget: input.widget, rendered: true }
  }

  const projectMessages = (messages: ChatClientSnapshot["messages"]) =>
    Object.freeze(
      messages.map((message) => {
        let presentation = messagePresentation.get(message.id)
        const cached = projectedMessages.get(message)
        if (cached && cached.presentation === presentation) return cached.message
        let parts = presentation?.attachmentParts ?? message.parts
        let renderIds = presentation?.renderIds
        const nextParts = parts.map((part) => {
          if (part.type === "tool-call" && part.name === SANDBOX_RUN_JAVASCRIPT_TOOL) {
            const key = toolResultKey(part.id, message.id)
            if (isSettledToolCall(part)) browserOutput.delete(key)
            const output = browserOutput.get(key)
            return output ? Object.freeze({ ...part, browserSandboxOutput: output }) : part
          }
          if (
            part.type !== "tool-call" ||
            part.name !== RENDER_WIDGET_TOOL ||
            part.state !== "complete" ||
            !part.input
          )
            return part
          const stored: ChatToolCallPart = part
          const alias = savedToolCallId(message.id, part.id)
          const canonical = stored.applicationPartId
            ? savedToolCallId(message.id, stored.applicationPartId, stored.responseTargetId)
            : alias
          const upstream = stored.upstreamToolCallId
          const renderId =
            stored.widgetRenderId ??
            renderIds?.get(alias) ??
            renderIds?.get(canonical) ??
            (upstream &&
            liveToolMessageIds.get(upstream) === message.id &&
            restoredWidgets.has(upstream)
              ? upstream
              : part.id)
          if (renderIds?.get(alias) !== renderId || renderIds.get(canonical) !== renderId) {
            renderIds = new Map(renderIds).set(alias, renderId).set(canonical, renderId)
          }
          return stored.widgetRenderId === renderId
            ? part
            : Object.freeze({ ...part, widgetRenderId: renderId })
        })
        if (nextParts.some((part, index) => part !== parts[index])) {
          Object.freeze(nextParts)
          parts = nextParts
        }
        if (renderIds && renderIds !== presentation?.renderIds) {
          presentation = { ...presentation, renderIds }
          messagePresentation.set(message.id, presentation)
          presentationVersion++
        }
        const projected = parts === message.parts ? message : Object.freeze({ ...message, parts })
        projectedMessages.set(message, { presentation, message: projected })
        return projected
      }),
    )

  const restoreCompletedWidgets = (messages: readonly UIMessage[]) => {
    if (state.thread?.role === "viewer") return
    for (const message of messages) {
      for (const part of message.parts) {
        if (
          part.type !== "tool-call" ||
          part.name !== RENDER_WIDGET_TOOL ||
          part.state !== "complete" ||
          !part.input
        )
          continue
        const stored: ChatToolCallPart = part
        const renderId = stored.widgetRenderId ?? part.id
        if (restoredWidgets.has(renderId) || restoringWidgets.has(renderId)) continue
        restoringWidgets.add(renderId)
        const generation = selectionGeneration
        const rendering = renderGeneration
        const { widgets, onRenderWidget } = widgetOptions()
        void renderWidget(part.input as RenderWidgetInput, renderId)
          .catch((error: unknown) => debug?.("error", "Saved widget could not be rendered", error))
          .finally(() => {
            if (generation !== selectionGeneration || rendering !== renderGeneration) return
            restoringWidgets.delete(renderId)
            if (
              widgets !== widgetOptions().widgets ||
              onRenderWidget !== widgetOptions().onRenderWidget
            )
              restoreCompletedWidgets(state.messages)
          })
      }
    }
  }

  const buildTools = () => {
    const selection = selectionGeneration
    return buildAgentTools(
      widgetOptions().widgets ?? {},
      currentHostTools(),
      renderWidget,
      debug,
      (name, declaration, toolCallId) => {
        const parameters = declaration.parameters
        const execution = toolExecutionGeneration
        const executingClient = client
        const executingIdentity = identity
        const apiUrl = authentication.apiUrl
        return () => {
          if (
            selection !== selectionGeneration ||
            execution !== toolExecutionGeneration ||
            executingClient !== client ||
            executingIdentity !== identity ||
            apiUrl !== authentication.apiUrl ||
            state.thread?.role === "viewer" ||
            !toolCallId ||
            !liveToolCalls.has(toolCallId)
          )
            throw new DOMException("Host tool authority changed", "AbortError")
          return resolveHostTool(currentHostTools(), name, parameters)
        }
      },
    ).map((tool) => {
      if (!tool.execute) return tool
      const execute = tool.execute
      return {
        ...tool,
        execute: async (
          input: Parameters<typeof execute>[0],
          context: Parameters<typeof execute>[1],
        ) => {
          const toolCallId = context?.toolCallId
          if (!toolCallId || !liveToolCalls.has(toolCallId)) {
            throw new Error(
              "A saved tool call cannot execute again. Send a new message to request it.",
            )
          }
          const results = toolResults
          const key = toolResultKey(toolCallId)
          const resultClientId = operation?.clientId
          const resultIdentity = identity
          const apiUrl = authentication.apiUrl
          try {
            const output: unknown = await execute(input, context)
            if (identity === resultIdentity && authentication.apiUrl === apiUrl)
              results.set(key, {
                outcome: "succeeded",
                output: output ?? null,
                clientId: resultClientId,
              })
            return output
          } catch (error) {
            if (
              !(error instanceof Error && HOST_TOOL_NOT_EXECUTED in error) &&
              identity === resultIdentity &&
              authentication.apiUrl === apiUrl
            )
              results.set(key, {
                outcome: "unknown",
                output: { error: error instanceof Error ? error.message : String(error) },
                clientId: resultClientId,
              })
            throw error
          }
        },
      }
    })
  }
  // Published as state so a UI can label a tool's transcript entry with its own title, including
  // the widget and questionnaire tools this session declares itself.
  const declareTools = () => {
    const tools = buildTools()
    const agentTools = tools.map((tool) => {
      const title = tool.metadata?.["title"]
      return {
        name: tool.name,
        title: typeof title === "string" && title.length > 0 ? title : undefined,
      }
    })
    // Compared by value: a host that rebuilds equivalent tool objects every render would
    // otherwise be notified of a change that then feeds its own update back in, forever.
    if (!sameAgentTools(state.agentTools, agentTools)) update({ agentTools })
    return tools
  }
  const forwardedProps = () => (live.debug ? { debug: true } : {})

  const threadRequest = async (
    init: RequestInit,
    auth: JwtOptions,
    owner: Operation,
  ): Promise<Response> => {
    if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
    const thread = state.thread
    if (!thread || typeof init.body !== "string")
      throw new Error("Open a conversation before sending.")
    const body = JSON.parse(init.body) as {
      messages: Array<{ role: string; toolCallId?: string }>
      tools: Array<Record<string, unknown>>
      forwardedProps?: Record<string, unknown>
      runId: string
      parentRunId?: string
    }
    let path = getRunChatUrl()
    let payload: unknown
    const sent =
      body.messages.at(-1)?.role === "user" && owner.kind === "submission" && ownsAttempt(owner)
        ? owner.submission
        : undefined
    const previous = sent?.delivery
    const quickReplies = previous ? previous.quickReplies === true : live.quickReplies === true
    const presentation = quickReplies ? { quickReplies: true as const } : {}
    if (sent) {
      if (retryExpired(sent.delivery)) throw new Error(EXPIRED_RETRY)
      owner.clientId = previous?.clientId ?? clientId
      payload = {
        ...body,
        threadId: thread.id,
        resume: undefined,
        parentRunId: undefined,
        messages: [body.messages.at(-1)],
        tools: previous?.tools ?? body.tools,
        forwardedProps: {
          ...body.forwardedProps,
          ...presentation,
          clientId: owner.clientId,
          clientMessageId: sent.id,
        },
      }
    } else {
      scopeCompletedToolCalls()
      const history = await loadThreadMessages(thread.id, auth, undefined, liveToolMessageIds)
      if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
      update({
        thread: threadFromRecord(history.thread, history.messages.length > 0),
      })
      retainToolResults(history)
      const available = history.pendingInteractions.filter((pending) =>
        toolResults.has(toolResultKey(pending.toolCallId)),
      )
      const source =
        available.find((pending) => pending.toolCallId === body.messages.at(-1)?.toolCallId) ??
        available[0]
      owner.clientId =
        (source && toolResults.get(toolResultKey(source.toolCallId))?.clientId) ?? clientId
      const results = history.pendingInteractions.flatMap((pending) => {
        const submitted = toolResults.get(toolResultKey(pending.toolCallId))
        return submitted && pending.sourceMessageId === source?.sourceMessageId
          ? [
              {
                ...toolGrant(pending),
                outcome: submitted.outcome,
                output: submitted.output,
              },
            ]
          : []
      })
      if (results.length === 0)
        return new Response("", { headers: { "Content-Type": "text/event-stream" } })
      path = getResolveChatToolResultUrl(thread.id)
      payload = {
        client_id: owner.clientId,
        run_id: body.runId,
        ...(body.parentRunId ? { parent_run_id: body.parentRunId } : {}),
        results,
      }
    }
    browserSandbox.manifest = undefined
    liveToolCalls.clear()
    update({ activeToolCallIds: [] })
    const headers = new Headers(init.headers)
    if (sent) headers.set("Idempotency-Key", sent.key)
    if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
    if (sent && !previous) {
      const scope = pendingScope(thread.id)
      const dispatch = {
        ...presentation,
        tools: body.tools,
        clientId,
        dispatchedAt: Date.now(),
        draftFileIds: sent.callbacks?.draftFileIds,
      }
      sent.delivery = { ...dispatch, scope }
      if (scope) {
        const { id, key, content } = sent
        const saved = storedPendingSubmission(scope, { save: { id, key, content, ...dispatch } })
        if (saved && dispatch.draftFileIds)
          storedThreadDraft(scope.apiUrl, scope.identity, scope.threadId, "", "sent")
      }
    }
    const response = await astralBeamChatFetch(path, {
      ...auth,
      ...init,
      headers,
      body: JSON.stringify(payload),
    }).catch((error: unknown) => {
      if (!currentOperation(owner)) throw error
      if (
        sent &&
        !previous &&
        isAstralBeamApiError(error) &&
        (error.status === 400 || error.status === 413 || error.status === 429)
      ) {
        if (sent.delivery?.scope)
          storedPendingSubmission(sent.delivery.scope, { clearKey: sent.key })
        sent.delivery = undefined
      }
      // The chat client rewraps failures, so the problem's limit is kept before it is lost.
      const limit = isAstralBeamApiError(error) ? error.body?.usage_limit : undefined
      if (limit) update({ usageLimitReached: { name: limit.name, resetsAt: limit.resets_at } })
      throw error
    })
    if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
    if (response.headers.get("Content-Type")?.includes("application/json")) {
      const receipt = (await response.json()) as {
        thread_version: number
        accepted_message_id: string
        usage_limit?: { name: string; resets_at: string }
      }
      if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
      update({
        thread: { ...state.thread!, version: receipt.thread_version },
        // Saved tool results whose continuation a used-up limit skipped.
        ...(receipt.usage_limit
          ? {
              usageLimitReached: {
                name: receipt.usage_limit.name,
                resetsAt: receipt.usage_limit.resets_at,
              },
            }
          : {}),
      })
      if (sent) {
        const history = await loadThreadMessages(thread.id, auth, undefined, liveToolMessageIds)
        if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
        const accepted = history.messages.find(
          (message) => message.id === receipt.accepted_message_id,
        )
        if (accepted) replaceAcceptedMessage(accepted)
        acceptSubmission()
      }
      return new Response("", { headers: { "Content-Type": "text/event-stream" } })
    }
    return response
  }

  // Read the live API base for each request without recreating the conversation.
  const connection = fetchServerSentEvents(
    () => resolveApiUrl(getRunChatUrl(), authentication.apiUrl),
    async () => {
      const owner = operation
      if (!owner || !currentOperation(owner))
        throw new DOMException("Request cancelled", "AbortError")
      const auth = await requestOptions()
      if (!currentOperation(owner)) throw new DOMException("Request cancelled", "AbortError")
      return {
        fetchClient: (_input, init) =>
          threadRequest(init ?? {}, { ...auth, signal: init?.signal ?? auth.signal }, owner),
      }
    },
  )
  const connect = connection.connect
  // Unwrap before ChatClient converts thrown errors into RUN_ERROR messages.
  connection.connect = async function* (...args) {
    try {
      for await (const chunk of connect(...args)) {
        if (chunk.type === EventType.TOOL_CALL_START && chunk.parentMessageId)
          liveToolMessageIds.set(chunk.toolCallId, chunk.parentMessageId)
        if (chunk.type !== EventType.MESSAGES_SNAPSHOT) {
          yield chunk
          continue
        }
        let aliases: Map<string, string> | undefined
        yield {
          ...chunk,
          messages: chunk.messages.map((message) => {
            if (message.role === "assistant") {
              aliases = historicalToolIds.get(message.id)
              return aliases && message.toolCalls
                ? {
                    ...message,
                    toolCalls: message.toolCalls.map((call) => ({
                      ...call,
                      id: aliases?.get(call.id) ?? call.id,
                    })),
                  }
                : message
            }
            if (message.role === "tool")
              return {
                ...message,
                toolCallId: aliases?.get(message.toolCallId) ?? message.toolCallId,
              }
            aliases = undefined
            return message
          }),
        }
      }
    } catch (error) {
      throw error instanceof Error && isAstralBeamApiError(error.cause) ? error.cause : error
    }
  }
  // TanStack fixes a client's thread ID, so each selected conversation gets its own client. A new
  // chat keeps its client after its first send creates the saved thread, which requests then name.
  const createClient = (): ChatClient => {
    const adapter: ConnectionAdapter = {
      ...connection,
      hydrate: (_id, options) => {
        const threadId = selectedId
        // A new chat has no saved history to request until its first send creates the thread.
        if (!threadId)
          return Promise.resolve({
            messages: [],
            activeRun: null,
            interrupts: null,
            page: { truncated: false },
          })
        // A newer full read supersedes earlier reads. An older page can refresh access only
        // while the selected thread and its operations are unchanged.
        const older = options?.before !== undefined
        const threadAtStart = state.thread
        const owner = older ? historyRead?.owner : { client: next, selection: selectionGeneration }
        const currentRead = () =>
          owner !== undefined && historyRead?.owner === owner && currentAuthority(owner)
        const read = (async () => {
          let history = await loadThreadMessages(
            threadId,
            await requestOptions(),
            options?.before,
            liveToolMessageIds,
          )
          // Result rows can straddle pages. Join them with their decision before projecting
          // the older UI window, while ChatClient owns prepending and pagination state.
          while (
            options?.before &&
            history.messages.every((message) => message.role === "tool") &&
            history.page_after
          ) {
            const earlier = await loadThreadMessages(
              threadId,
              await requestOptions(),
              history.page_after,
              liveToolMessageIds,
            )
            history = { ...earlier, messages: [...earlier.messages, ...history.messages] }
          }
          if (!currentRead()) throw new DOMException("Conversation changed", "AbortError")
          // A changed grant or revision invalidates the displayed head. The full read owns
          // current access and tool state. Close a revoked writer's controls immediately.
          if (
            older &&
            threadAtStart &&
            threadAtStart === state.thread &&
            !operation &&
            submission?.phase !== "submitting" &&
            (history.thread.version > threadAtStart.version ||
              history.thread.role !== threadAtStart.role ||
              history.thread.writer_active !== threadAtStart.writerActive ||
              history.pendingInteractions.length !== state.pendingInteractions.length ||
              history.pendingInteractions.some(
                (grant, index) =>
                  grant.responseTargetId !== state.pendingInteractions[index]?.responseTargetId,
              ))
          ) {
            if (history.thread.role === "viewer") {
              disposeRenders()
              update({ thread: { ...threadAtStart, role: "viewer" } })
            }
            await refreshThread(false)
            throw new DOMException("Conversation changed", "AbortError")
          }
          if (!older) retainToolResults(history)
          threadRecords = older ? [...history.messages, ...threadRecords] : history.messages
          const pageIds = new Set(history.messages.map((message) => message.id))
          const messages = projectThreadMessages(
            threadRecords,
            older ? state.pendingInteractions : history.pendingInteractions,
            liveToolMessageIds,
          ).filter((message) => pageIds.has(message.id))
          rememberAttachments(messages)
          if (older) update({ messagesCursor: history.page_after ?? undefined })
          else {
            if (history.thread.role === "viewer") disposeRenders()
            const agentChanged = state.thread?.agentId !== history.thread.agent_id
            submission ??= recoverSubmission(threadId)
            update({
              thread: threadFromRecord(history.thread, history.messages.length > 0),
              messagesCursor: history.page_after ?? undefined,
              pendingInteractions: history.pendingInteractions,
              submission: submission && project(submission),
            })
            if (agentChanged) void resolveCapabilities()
            // TanStack leaves local messages unchanged for an empty hydration page.
            // An empty saved thread must remove rejected optimistic input.
            if (messages.length === 0) next.setMessagesManually([])
            const pending = submission
            const { auth } = state
            if (
              pending?.phase === "failed" &&
              auth.status === "ready" &&
              currentRead() &&
              history.messages.some(
                (message) =>
                  message.role === "user" &&
                  message.client_message_id === pending.id &&
                  message.author_tenant_user_id === auth.currentUser.user.id,
              )
            )
              acceptSubmission()
          }
          // Foreground execution has no replay stream to join. Pending interactions remain
          // application-owned because several turns can wait independently in one thread.
          return {
            messages,
            activeRun: null,
            interrupts: null,
            page: history.page_after
              ? { truncated: true as const, cursor: history.page_after }
              : { truncated: false as const },
          }
        })()
        if (!older && owner) {
          // Settle the phase after ChatClient applies the page, including hydration on React remount.
          const completion = read
            .then(
              () => "idle" as const,
              () => "failed" as const,
            )
            .then((history) => {
              if (historyRead && currentRead()) {
                historyRead.phase = history
                if (unsubscribeSnapshot) observeSnapshot()
                update({})
              }
              return read
            })
          historyRead = {
            owner,
            phase:
              state.messages.length > 0 || state.thread?.hasMessages === false
                ? "refreshing"
                : "loading",
            completion,
          }
          void completion.catch(() => undefined)
          update({ olderMessagesLoading: false })
        }
        return read
      },
    }
    const next: ChatClient = new ChatClient({
      connection: adapter,
      threadId: selectedId ?? clientId,
      persistence: true,
      history: { pageSize: 100 },
      queue: "drop",
      tools: declareTools(),
      forwardedProps: forwardedProps(),
      onInterruptStateChange: (interrupts) => {
        if (client === next) debug?.("tool", "interrupt state changed", interrupts)
      },
      onCustomEvent: (eventType, data) => {
        if (client !== next) return
        if (eventType === BROWSER_SANDBOX_FILES_EVENT && state.capabilities.browserSandbox) {
          const manifest = data as { runtime: string } & BrowserSandboxTools["manifest"]
          if (manifest?.runtime !== state.capabilities.browserSandbox) return resetBrowserSandbox()
          try {
            browserSandbox.manifest = {
              files: readBrowserSandboxAttachments(manifest.files),
              tools: Array.isArray(manifest.tools) ? manifest.tools : [],
            }
          } catch (error) {
            resetBrowserSandbox()
            reportError(error)
          }
          return
        }
        if (eventType === "astralbeam_thread") {
          const event = data as {
            threadId: string
            version: number
            saved?: boolean
            acceptedMessageId?: string
            acceptedMessage?: ChatHistoryPageEncodedMessagesItem
            executableToolCallIds?: string[]
          }
          if (state.thread?.id === event.threadId) {
            if (submission?.phase === "submitting") {
              if (event.acceptedMessage) replaceAcceptedMessage(event.acceptedMessage)
              if (event.acceptedMessageId) acceptSubmission()
            }
            if (event.saved)
              for (const id of event.executableToolCallIds ?? []) {
                if (!liveToolCalls.has(id)) toolResults.delete(toolResultKey(id))
                liveToolCalls.add(id)
              }
            update({
              thread: { ...state.thread, version: event.version },
              activeToolCallIds: [...liveToolCalls],
            })
          }
          return
        }
        if (eventType === "astralbeam_mcp_tools") {
          const event = data as {
            tools?: { name: string; title: string }[]
            unavailable?: string[]
          }
          const titles: Record<string, string> = {}
          for (const tool of event.tools ?? [])
            if (typeof tool.name === "string" && typeof tool.title === "string")
              titles[tool.name] = tool.title
          update({ serverToolTitles: titles, unavailableMcpConnections: event.unavailable ?? [] })
          return
        }
        const limit = data as { name?: unknown; resetsAt?: unknown } | undefined
        if (
          eventType === USAGE_LIMIT_REACHED_EVENT &&
          typeof limit?.name === "string" &&
          typeof limit.resetsAt === "string"
        ) {
          update({ usageLimitReached: { name: limit.name, resetsAt: limit.resetsAt } })
          return
        }
        if (eventType === COMPACTION_STARTED_EVENT || eventType === COMPACTION_ENDED_EVENT) {
          update({ preparingContext: eventType === COMPACTION_STARTED_EVENT })
          return
        }
        const value = (data as { state?: unknown } | undefined)?.state
        if (
          eventType === SANDBOX_STATUS_EVENT &&
          (value === "starting" || value === "ready" || value === "error")
        ) {
          debug?.("sandbox", `sandbox ${value}`)
          update({ sandboxStatus: value })
          return
        }
        debug?.("stream", `custom event "${eventType}"`, data)
      },
      // Read per event rather than captured, so a `debug` update reaches the next chunk.
      onChunk: (chunk) => {
        if (client !== next) return
        if (chunk.type === EventType.RUN_STARTED)
          update({ serverToolTitles: {}, unavailableMcpConnections: [] })
        live.streamCallbacks?.onChunk?.(chunk)
      },
      onResponse: (response) => {
        if (client === next) live.streamCallbacks?.onResponse?.(response)
      },
      onFinish: (message) => {
        if (client === next) live.streamCallbacks?.onFinish?.(message)
      },
      onError: (error) => {
        if (client !== next) return
        // An unaccepted send keeps its failure on the submission.
        if (submission?.phase !== "submitting" && error.name !== "AbortError") update({ error })
        notifyError(error)
      },
    })
    return next
  }
  let selectedId: string | undefined
  let client = createClient()
  let unsubscribeSnapshot: (() => void) | undefined
  let snapshotMessages: ChatClientSnapshot["messages"] | undefined
  let projectedPresentationVersion = -1
  const observeSnapshot = () => {
    const snapshot = client.getSnapshot()
    const messagesChanged =
      snapshotMessages !== snapshot.messages || projectedPresentationVersion !== presentationVersion
    if (!messagesChanged && clientStatus === snapshot.status) return
    const next: Partial<AstralBeamChatState> = {}
    if (snapshot.status === "ready" || snapshot.status === "error") next.preparingContext = false
    if (clientStatus !== snapshot.status && snapshot.status === "submitted")
      next.usageLimitReached = undefined
    clientStatus = snapshot.status
    if (messagesChanged) {
      next.messages = projectMessages(snapshot.messages)
      next.sandbox = collectSandboxActivity(next.messages)
      snapshotMessages = snapshot.messages
      projectedPresentationVersion = presentationVersion
    }
    update(next)
    if (messagesChanged) restoreCompletedWidgets(state.messages)
  }
  const attachClient = () => {
    if (!unsubscribeSnapshot) {
      const observed = client
      const generation = selectionGeneration
      unsubscribeSnapshot = observed.subscribeSnapshot(() => {
        if (client === observed && generation === selectionGeneration) observeSnapshot()
      })
      observeSnapshot()
      restoreCompletedWidgets(state.messages)
    }
    client.attach()
  }
  const replaceClient = (messages?: ChatClientSnapshot["messages"]) => {
    const previous = client
    operation = undefined
    historyRead = undefined
    unsubscribeSnapshot?.()
    unsubscribeSnapshot = undefined
    snapshotMessages = undefined
    // Swap first, so the old client's reports on stop and detach are dropped.
    client = createClient()
    if (messages) client.setMessagesManually(messages)
    clientStatus = "ready"
    previous.stop()
    previous.detach()
    liveToolCalls.clear()
    update({ activeToolCallIds: [] })
    if (started) attachClient()
    previous.dispose()
  }

  // Hydrated tool IDs identify one stored target. Native stream IDs remain unchanged
  // while their originating client's interrupt bindings are active.
  const scopeCompletedToolCalls = () => {
    historicalToolIds.clear()
    client.setMessagesManually(
      client.getSnapshot().messages.map((message) => {
        const aliases = new Map<string, string>()
        const parts = message.parts.map((part) => {
          if (part.type !== "tool-call" || webPartMetadata(part).providerExecuted) return part
          const stored = part as ChatToolCallPart
          const upstreamToolCallId = stored.upstreamToolCallId ?? part.id
          if (liveToolMessageIds.get(upstreamToolCallId) === message.id && !isSettledToolCall(part))
            return part
          const id = savedToolCallId(
            message.id,
            stored.applicationPartId ?? upstreamToolCallId,
            stored.responseTargetId,
          )
          aliases.set(upstreamToolCallId, id)
          return {
            ...part,
            upstreamToolCallId,
            id,
            ...(part.name === RENDER_WIDGET_TOOL
              ? {
                  widgetRenderId:
                    stored.widgetRenderId ??
                    messagePresentation
                      .get(message.id)
                      ?.renderIds?.get(savedToolCallId(message.id, part.id)) ??
                    part.id,
                }
              : {}),
          }
        })
        if (aliases.size) historicalToolIds.set(message.id, aliases)
        return { ...message, parts }
      }),
    )
  }

  const changeSelection = (threadId?: string) => {
    const previousId = state.thread?.id
    const released = releaseSubmission("The conversation changed before this was sent.")
    if (previousId) {
      if (released?.phase === "failed") submissions.set(previousId, released)
      else submissions.delete(previousId)
      threadToolResults.set(previousId, toolResults)
    }
    selectionGeneration++
    capabilitiesResolved = false
    resetBrowserSandbox()
    historyRead = undefined
    selectedId = threadId
    requestController.abort()
    requestController = new AbortController()
    toolResults = threadToolResults.get(threadId ?? "") ?? new Map<string, ToolResult>()
    historicalToolIds.clear()
    liveToolMessageIds.clear()
    threadRecords = []
    messagePresentation.clear()
    projectedMessages = new WeakMap()
    presentationVersion++
    disposeRenders()
    update({
      thread: undefined,
      capabilities: { ...state.capabilities, browserSandbox: null },
      messages: [],
      submission: undefined,
      error: undefined,
      sandbox: { files: [], commands: [] },
      sandboxStatus: undefined,
      preparingContext: false,
      usageLimitReached: undefined,
      pendingInteractions: [],
      serverToolTitles: {},
      unavailableMcpConnections: [],
      messagesCursor: undefined,
      olderMessagesLoading: false,
    })
    replaceClient()
  }

  const openThread = async (id: string, restoring = false) => {
    changeSelection(id)
    const generation = selectionGeneration
    submission = submissions.get(id)
    if (submission) update({ submission: project(submission) })
    try {
      if (!started) attachClient()
      await waitForHistory({ client, selection: generation })
      if (generation !== selectionGeneration) return
      if (threadKey) selectedThread(threadKey, id)
    } catch (error) {
      if (generation !== selectionGeneration) return
      if (
        restoring &&
        (live.threadId === undefined || live.threadId === "auto") &&
        isAstralBeamApiError(error) &&
        error.status === 404
      )
        newThread()
      else reportError(error)
    }
  }

  const newThread = () => {
    changeSelection()
    if (started) void resolveCapabilities()
    if (threadKey) selectedThread(threadKey, null)
    else startWithNewThread = true
  }

  const selectConfiguredThread = (restoring = false) => {
    let selected = live.threadId
    if (selected === undefined || selected === "auto") {
      if (!threadKey) return
      selected = selectedThread(threadKey)
    }
    if (selected && selected !== "new") {
      if (selected === state.thread?.id && threadKey) selectedThread(threadKey, selected)
      else void openThread(selected, restoring)
    } else if (!restoring) newThread()
  }

  // A cancelled send's thread is never published, so it cannot capture a later send.
  const ensureThread = async (attempt: SubmissionAttempt) => {
    if (state.thread) return
    const options = await requestOptions()
    if (!ownsAttempt(attempt)) throw new DOMException("Send cancelled", "AbortError")
    const record = await createChatThread(live.agentId ? { agent_id: live.agentId } : {}, options)
    if (!ownsAttempt(attempt)) throw new DOMException("Send cancelled", "AbortError")
    selectedId = record.id
    update({ thread: threadFromRecord(record, false) })
    if (threadKey) selectedThread(threadKey, record.id)
  }

  // Reloads saved history behind the transcript. Only an explicit refresh clears a shown failure.
  const refreshThread = async (explicit = true) => {
    // Detaching would cancel an active stream, which reconciles its history on completion.
    if (!selectedId || client.getIsLoading()) return
    const generation = selectionGeneration
    try {
      client.detach()
      attachClient()
      await waitForHistory({ client, selection: generation })
      if (explicit && generation === selectionGeneration) update({ error: undefined })
    } catch (error) {
      if (generation !== selectionGeneration) return
      if (isAstralBeamApiError(error) && error.status === 404) newThread()
      else reportError(error)
    }
  }

  const loadOlderMessages = async () => {
    if (
      !client.getHasOlderMessages() ||
      state.olderMessagesLoading ||
      state.history !== "idle" ||
      submission?.phase === "submitting"
    )
      return
    const generation = selectionGeneration
    update({ olderMessagesLoading: true })
    try {
      await client.loadOlderMessages()
      if (generation === selectionGeneration && unsubscribeSnapshot) observeSnapshot()
    } catch (error) {
      if (generation === selectionGeneration) reportError(error)
    } finally {
      if (generation === selectionGeneration) update({ olderMessagesLoading: false })
    }
  }

  const renameThread = async (title: string) => {
    const thread = state.thread
    if (!thread || thread.role !== "manager") return false
    const generation = selectionGeneration
    try {
      const record = await updateChatThread(
        thread.id,
        { title, expected_version: thread.version },
        await requestOptions(),
      )
      if (generation !== selectionGeneration) return false
      const renamed = threadFromRecord(record, thread.hasMessages)
      update({ thread: renamed })
      return true
    } catch (error) {
      if (generation === selectionGeneration) reportError(error)
      return false
    }
  }

  const deleteThread = async (thread = state.thread) => {
    if (!thread || thread.role !== "manager") return false
    const generation = selectionGeneration
    try {
      await deleteChatThread(
        thread.id,
        { expected_version: String(thread.version) },
        await requestOptions(),
      )
      if (generation === selectionGeneration && state.thread?.id === thread.id) newThread()
      return true
    } catch (error) {
      if (generation === selectionGeneration) reportError(error)
      return false
    }
  }

  const addToolResult = async (
    result: Parameters<ChatClient["addToolResult"]>[0] | { toolCallId: string },
  ) => {
    const generation = selectionGeneration
    if (operation || submission?.phase === "submitting" || client.getIsLoading()) {
      reportError(new Error("Wait for this client's current request to finish before responding."))
      return
    }
    const current = authenticationState(authentication)
    const key = toolResultKey(result.toolCallId)
    const pending = state.pendingInteractions.find((item) => item.toolCallId === result.toolCallId)
    const closure =
      !("tool" in result) &&
      pending &&
      (state.thread?.role === "manager" ||
        (current.status === "ready" && pending.targetTenantUserId === current.currentUser.user.id))
    const questionnaire =
      "tool" in result &&
      result.tool === ASK_QUESTIONNAIRE_TOOL &&
      current.status === "ready" &&
      pending?.targetTenantUserId === current.currentUser.user.id
    if (
      state.thread?.role === "viewer" ||
      (!liveToolCalls.has(result.toolCallId) && !questionnaire && !closure && !toolResults.has(key))
    ) {
      reportError(
        new Error("This tool call belongs to another session and cannot be executed here."),
      )
      return
    }
    if (!toolResults.has(key)) {
      if (closure) toolResults.set(key, { outcome: "unknown", output: null })
      else if ("tool" in result) {
        const output: unknown = result.output
        toolResults.set(key, {
          outcome: result.state === "output-error" ? "failed" : "succeeded",
          output: output ?? null,
        })
      }
    }
    const owner: Operation = {
      kind: "tool-result",
      client,
      selection: generation,
    }
    operation = owner
    try {
      update({})
      if (!currentOperation(owner)) return
      scopeCompletedToolCalls()
      if (!currentOperation(owner)) return
      if (pending) {
        owner.client.stop()
        await refreshThread(false)
        if (!currentOperation(owner)) return
        await owner.client.append({
          role: "tool",
          toolCallId: result.toolCallId,
          content: JSON.stringify(toolResults.get(toolResultKey(result.toolCallId))),
        })
      } else if ("tool" in result) {
        await owner.client.addToolResult(result)
      }
      if (currentOperation(owner)) await refreshThread(false)
    } finally {
      finishOperation(owner)
    }
  }
  const abandonToolCall = (toolCallId: string) => addToolResult({ toolCallId })

  // Dispatches an admitted send. It resumes after each wait only while it still owns its scope, and
  // a send taken during a full history read waits for that read.
  const deliver = async (sent: Submission): Promise<ChatSubmission> => {
    if (sent !== submission || sent.phase !== "submitting") return project(sent)
    const attempt: SubmissionAttempt = {
      kind: "submission",
      submission: sent,
      client,
      selection: selectionGeneration,
    }
    operation = attempt
    try {
      await getValidChatAuthToken(authentication)
      if (!(await waitToDispatch(attempt))) return project(sent)
      await ensureThread(attempt)
      if (!ownsAttempt(attempt)) return project(sent)
      const browserRetry = sent.delivery?.tools.some(
        (tool) => tool.name === SANDBOX_RUN_JAVASCRIPT_TOOL,
      )
      if (!sent.delivery || !capabilitiesResolved || browserRetry) {
        const capabilitiesReady = await resolveCapabilities()
        if (!ownsAttempt(attempt)) return project(sent)
        // A fresh send can proceed without browser declarations. A retry must replay its original tools.
        if (browserRetry && (!capabilitiesReady || !state.capabilities.browserSandbox))
          throw new Error("Conversation capabilities could not be loaded. Try sending again.")
      }
      sent.callbacks?.onThreadReady?.(state.thread!.id)
      if (!ownsAttempt(attempt)) return project(sent)
      scopeCompletedToolCalls()
      if (!(await waitToDispatch(attempt))) return project(sent)
      if (typeof sent.content !== "string" || sent.content.trim()) {
        const content = typeof sent.content === "string" ? { content: sent.content } : sent.content
        await attempt.client.sendMessage({
          ...content,
          metadata: { ...content.metadata, astralbeamSubmissionId: sent.id },
        })
      }
      if (!currentAttempt(attempt)) return project(sent)
      endUnaccepted(sent, attempt.client.getError())
      if (currentAttempt(attempt)) await refreshThread(false)
    } catch (error) {
      if (!currentAttempt(attempt)) return project(sent)
      const failure = error instanceof Error ? error : new Error(String(error))
      if (failure.name === "AbortError") endUnaccepted(sent)
      else if (endUnaccepted(sent, failure)) notifyError(failure)
    } finally {
      finishOperation(attempt)
    }
    return project(sent)
  }

  const sendMessage = async (
    content: string | MultimodalContent,
    callbacks?: ChatSubmissionCallbacks,
  ): Promise<ChatSubmission> => {
    const rejection =
      operation || submission?.phase === "submitting" || client.getIsLoading()
        ? "Wait for this client's current request to finish before sending."
        : state.history === "loading"
          ? "Wait for this conversation to load before sending."
          : state.history === "failed"
            ? HISTORY_FAILED
            : state.thread?.agentId === null
              ? "This conversation’s agent is unavailable. Start a new conversation to continue."
              : state.thread?.role === "viewer"
                ? "You have read-only access to this conversation."
                : submission?.phase === "failed"
                  ? "The previous message’s acceptance is unconfirmed. Retry that message before sending different text, or start a new conversation."
                  : undefined
    // A rejected attempt stays its caller's and never replaces the session's submission.
    if (rejection) return { id: newUuid(), content, phase: "refused", error: new Error(rejection) }
    const sent: Submission = {
      id: newUuid(),
      content,
      phase: "submitting",
      key: newUuid(),
      callbacks,
    }
    submission = sent
    update({ submission: project(sent), error: undefined, olderMessagesLoading: false })
    client.stop()
    liveToolCalls.clear()
    scopeCompletedToolCalls()
    liveToolMessageIds.clear()
    update({ activeToolCallIds: [] })
    const refused = new Promise<void>((resolve) => (sent.onRefused = resolve))
    return Promise.race([deliver(sent), refused.then(() => project(sent))])
  }

  const retry = async () => {
    const sent = submission
    if (operation || client.getIsLoading() || sent?.phase !== "failed") return undefined
    if (retryExpired(sent.delivery)) {
      sent.error = new Error(EXPIRED_RETRY)
      const expired = project(sent)
      update({ submission: expired })
      return expired
    }
    if (!settle(sent, "submitting")) return undefined
    update({ error: undefined })
    return deliver(sent)
  }

  const observeAuthentication = () => {
    const auth = authenticationState(authentication)
    const previous = state.auth
    if (auth.status === "ready") {
      const nextIdentity = authenticationIdentity(auth.currentUser)
      if (identity !== undefined && identity !== nextIdentity) {
        releaseSubmission("The account changed before this was sent.")
        submissions.clear()
        threadToolResults.clear()
        toolResults.clear()
        changeSelection()
        threadKey = undefined
      }
      identity = nextIdentity
      const scope = JSON.stringify(chatPlacementKey(live))
      const nextThreadKey = `astralbeam:thread:${live.apiUrl ?? DEFAULT_API_URL}:${nextIdentity}:session:${scope}`
      if (threadKey !== nextThreadKey) {
        // The first identity has nothing to clear, so a send made before it resolves continues.
        if (threadKey !== undefined) changeSelection()
        threadKey = nextThreadKey
        if (startWithNewThread) {
          selectedThread(nextThreadKey, null)
          startWithNewThread = false
        } else {
          selectConfiguredThread(true)
        }
      }
      if (capabilityIdentity !== nextIdentity) {
        capabilityIdentity = nextIdentity
        void resolveCapabilities()
      }
    }
    update({ auth })
    if (auth.status === "error") resetBrowserSandbox()
    if (auth.status === "error" && (previous.status !== "error" || previous.error !== auth.error))
      live.streamCallbacks?.onError?.(auth.error)
  }
  const start = () => {
    if (started) return
    started = true
    const interruptedHydration = requestController.signal.aborted && client.getIsHydrating()
    client.updateOptions({ tools: declareTools() })
    if (requestController.signal.aborted) requestController = new AbortController()
    unsubscribeAuthentication = subscribeAuthentication(authentication, observeAuthentication)
    observeAuthentication()
    stopAuthentication = startAuthentication(authentication)
    if (interruptedHydration) replaceClient(client.getSnapshot().messages)
    else attachClient()
  }
  if (!deferStart) start()

  return {
    start,
    getState: () => state,
    getOptions: () => live,
    attachView: (options) => {
      if (view) throw new Error("This chat session already has a view attached")
      const binding = { options }
      const refresh = () => {
        client.updateOptions({ tools: declareTools() })
        restoreCompletedWidgets(state.messages)
      }
      disposeRenders()
      view = binding
      refresh()
      return {
        update: (next) => {
          if (view !== binding) return
          const previous = binding.options
          binding.options = next
          if (previous.widgets !== next.widgets || previous.onRenderWidget !== next.onRenderWidget)
            refresh()
        },
        dispose: () => {
          if (view !== binding) return
          disposeRenders()
          view = undefined
          refresh()
        },
      }
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    updateOptions: (next) => {
      const agent = live.agentId
      const quickReplies = live.quickReplies
      const apiUrl = live.apiUrl
      const selectedId = live.threadId
      const placementKey = chatPlacementKey(live)
      const { widgets, onRenderWidget } = live
      live = { ...live, ...next }
      const placementChanged = chatPlacementKey(live) !== placementKey
      debug = createDebugLogger(live.debug)
      updateAuthentication(authentication, {
        apiUrl: live.apiUrl,
        fetchAstralBeamToken: live.fetchAstralBeamToken ?? { url: DEFAULT_CHAT_AUTH_TOKEN_URL },
      })
      authentication.debug = debug
      client.updateOptions({ tools: declareTools(), forwardedProps: forwardedProps() })
      if (live.apiUrl !== apiUrl) {
        releaseSubmission("The chat service changed before this was sent.")
        submissions.clear()
        threadToolResults.clear()
        toolResults.clear()
        changeSelection()
        threadKey = undefined
        observeAuthentication()
      } else if (placementChanged) {
        startWithNewThread = false
        if (!state.thread || live.threadId !== state.thread.id) changeSelection()
        threadKey = undefined
        observeAuthentication()
      } else if (live.threadId !== selectedId) {
        selectConfiguredThread()
      }
      if (quickReplies !== live.quickReplies) update({})
      if (widgets !== live.widgets || onRenderWidget !== live.onRenderWidget)
        restoreCompletedWidgets(state.messages)
      if (started && (live.agentId !== agent || live.apiUrl !== apiUrl || placementChanged))
        void resolveCapabilities()
    },
    sendMessage,
    retry,
    addToolResult,
    // Stop ends the active attempt: a never-dispatched input returns to its sender, and one the
    // server may have stays failed with its key for Retry.
    stop: () => {
      toolExecutionGeneration++
      resetBrowserSandbox()
      const stopped = submission
      const owner = operation
      if (stopped?.phase === "submitting") endUnaccepted(stopped)
      client.stop()
      liveToolCalls.clear()
      update({ activeToolCallIds: [], sandboxStatus: undefined })
      if (owner) finishOperation(owner)
      if (stopped?.phase === "refused") stopped.onRefused?.()
    },
    retryAuthentication: () => {
      void getValidChatAuthToken({ ...authentication, force: true }).catch(() => undefined)
    },
    reload: async () => {
      if (client.getIsLoading()) return
      const generation = selectionGeneration
      await refreshThread()
      if (generation !== selectionGeneration || state.error) return
      const attempted = new Set<string>()
      while (generation === selectionGeneration) {
        const pending = state.pendingInteractions.find(
          (item) =>
            !attempted.has(item.sourceMessageId) && toolResults.has(toolResultKey(item.toolCallId)),
        )
        if (!pending) return
        attempted.add(pending.sourceMessageId)
        await addToolResult({ toolCallId: pending.toolCallId })
        if (state.error) return
      }
    },
    searchThreads: async (q = "", cursor, signal) => {
      const options = await requestOptions()
      const page = await listChatThreads(
        { q, page_size: 50, ...(cursor ? { page_after: cursor } : {}) },
        { ...options, signal: AbortSignal.any([options.signal, ...(signal ? [signal] : [])]) },
      )
      return {
        items: page.items.map((record) => threadFromRecord(record)),
        page_after: page.page_after,
      }
    },
    openThread,
    renameThread,
    deleteThread,
    refreshThread: () => refreshThread(),
    loadOlderMessages,
    uploadAttachment: async ({ data, filename, mimeType }) => {
      const agentId = state.thread ? state.thread.agentId : live.agentId
      const [encoded, options] = await Promise.all([data, requestOptions(false)])
      return uploadChatFile(
        {
          ...(agentId ? { agentId } : {}),
          type: mimeType.startsWith("image/") ? "image" : "document",
          source: { type: "data", value: encoded, mimeType },
          metadata: { filename },
        },
        options,
      )
    },
    getThreadAttachment: async (params, options) => {
      if (!params.threadId && !options?.preview)
        throw new Error("A conversation ID is required to download files.")
      const auth = await requestOptions(!!params.threadId || !options?.preview)
      const download: GetThreadAttachmentParams = { ...params, delivery: "direct" }
      if (!capabilitiesResolved || state.capabilities.browserSandbox) delete download.delivery
      return loadThreadFile(download, auth, options?.preview)
    },
    getMcpCatalog: async () => personalMcpGetCatalog(await requestOptions(false)),
    manageMcpConnection: async (operation) => {
      const result = await manageMcpConnection(operation, await requestOptions(false))
      if ("id" in operation) clearUnavailableMcpConnection(operation.id)
      else if (result && "id" in result) clearUnavailableMcpConnection(result.id)
      return result
    },
    authorizeMcpConnection: async (input) => {
      const id = await authorizeMcpConnection(input, () => requestOptions(false))
      clearUnavailableMcpConnection(id)
    },
    abandonToolCall,
    reset: () => {
      debug?.("status", "conversation reset")
      newThread()
      if (state.auth.status === "ready") {
        const draftIdentity = chatDraftIdentity(
          authenticationIdentity(state.auth.currentUser),
          live,
        )
        const apiUrl = live.apiUrl ?? DEFAULT_API_URL
        storedThreadDraft(apiUrl, draftIdentity, "", "")
        storedThreadDraft(apiUrl, draftIdentity, "", "", "sent")
        void storedThreadAttachments({
          apiUrl,
          identity: draftIdentity,
          threadId: "",
          update: () => [],
        }).catch((error: unknown) => debug?.("error", "Draft could not be cleared", error))
      }
      view?.options.onReset()
    },
    dispose: () => {
      resetBrowserSandbox()
      releaseSubmission("The chat closed before this was sent.")
      operation = undefined
      historyRead = undefined
      unsubscribeSnapshot?.()
      unsubscribeSnapshot = undefined
      client.detach()
      disposeRenders()
      client.stop()
      requestController.abort()
      selectionGeneration++
      capabilitiesGeneration++
      capabilitiesResolved = false
      capabilityIdentity = undefined
      stopAuthentication?.()
      unsubscribeAuthentication?.()
      disposeChatAuthentication(authentication)
      started = false
      // React Strict Mode immediately restarts a committed session. Dispose the client only if
      // that restart did not happen: https://react.dev/reference/react/useEffect#caveats
      queueMicrotask(() => {
        if (!started) {
          client.dispose()
          threadKey = undefined
          messagePresentation.clear()
          projectedMessages = new WeakMap()
        }
      })
      listeners.clear()
    },
  }
}

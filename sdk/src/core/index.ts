// The headless AstralBeam entry: everything the styled widget knows about the chat protocol,
// with no markup and no framework. `@astralbeam/sdk/react` builds `useAstralBeamChat` on it.

export {
  type AgentToolInfo,
  type AstralBeamChatCore,
  type AstralBeamChatCoreOptions,
  type AstralBeamChatState,
  type ChatStreamCallbacks,
  type ChatSubmission,
  type ChatSubmissionCallbacks,
  createAstralBeamChat,
  type WidgetRenderRequest,
} from "./session.ts"
export type { ChatAuthenticationState } from "./auth.ts"
export type { ChatThread, ChatPendingInteraction } from "./threads.ts"
export { buildAgentTools, type WidgetDeclaration } from "./agent-tools.ts"
export { hasPendingToolRun, isSettledToolCall, lastPartInProgress } from "./messages.ts"
export {
  collectSandboxActivity,
  describeSandboxCommandRun,
  isSandboxTool,
  readSandboxArtifact,
  readSandboxCommandRun,
  readSandboxFileWrite,
  sandboxRefusal,
} from "./sandbox.ts"
export {
  ASK_QUESTIONNAIRE_TOOL,
  BROWSER_SANDBOX_FILES_EVENT,
  RENDER_WIDGET_TOOL,
  SANDBOX_LIST_FILES_TOOL,
  SANDBOX_PUBLISH_ARTIFACT_TOOL,
  SANDBOX_READ_FILE_TOOL,
  SANDBOX_RUN_COMMAND_TOOL,
  SANDBOX_RUN_JAVASCRIPT_TOOL,
  SANDBOX_STATUS_EVENT,
  SANDBOX_WRITE_FILE_TOOL,
} from "./protocol.ts"
export type {
  RenderWidgetInput,
  SandboxActivity,
  SandboxArtifact,
  SandboxCommandRun,
  SandboxFileWrite,
  SandboxStatus,
} from "./types.ts"
// No defineWidget: a core widget is declared without a render, so its generic would type nothing.
export { defineTool } from "../lib/define.ts"
export type {
  InferParameters,
  JsonSchemaObject,
  ParametersSchema,
  StandardSchemaV1,
  ToolDefinition,
  ToolExecutionContext,
} from "../lib/types.ts"
export { getBrowserSandboxToolDefinitions } from "./browser-sandbox-tools.ts"
export type { WebSource, WebCitation, WebEvidence, WebPartMetadata } from "./web.ts"

export type { McpCatalog, McpConnectionOperation } from "./mcp.ts"
export type { QuickReply, ChatQuickReplies } from "./quick-replies.ts"
export { isQuickReplyToolPart } from "./quick-replies.ts"

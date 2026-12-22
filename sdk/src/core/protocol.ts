// Names and events of the AstralBeam chat protocol, shared by every consumer: the styled
// widget, the headless core, and the endpoint (platform/src/routes/api/v1/chat); keep them in step.

// Client tools every chat mount declares to the agent: the endpoint forwards
// them verbatim and the host executes them in its page.
export const RENDER_WIDGET_TOOL = "render_widget"
export const ASK_QUESTIONNAIRE_TOOL = "ask_questionnaire"

// Sandbox names are shared by remote server tools and the capability-limited browser provider.
export const SANDBOX_WRITE_FILE_TOOL = "sandbox_write_file"
export const SANDBOX_PUBLISH_ARTIFACT_TOOL = "sandbox_publish_artifact"
export const SANDBOX_READ_FILE_TOOL = "sandbox_read_file"
export const SANDBOX_LIST_FILES_TOOL = "sandbox_list_files"
export const SANDBOX_RUN_COMMAND_TOOL = "sandbox_run_command"
export const SANDBOX_RUN_JAVASCRIPT_TOOL = "sandbox_run_javascript"

export const BROWSER_SANDBOX_FILES_EVENT = "astralbeam.browser_sandbox.files"

/** CUSTOM stream event carrying sandbox provisioning progress, which no tool result can report. */
export const SANDBOX_STATUS_EVENT = "astralbeam.sandbox.status"

/** CUSTOM stream event naming the usage limit that ended a run between model calls. */
export const USAGE_LIMIT_REACHED_EVENT = "astralbeam.usage_limit.reached"

export const COMPACTION_STARTED_EVENT = "compaction:started"
export const COMPACTION_ENDED_EVENT = "compaction:ended"

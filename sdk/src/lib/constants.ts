// Loaded eagerly by the client entry (and the React wrapper); keep this module
// tiny and free of chat-chunk imports so dist/client.js stays a small loader.

/** Name shown in the widget's header when the mount options give none. */
export const DEFAULT_TITLE = "AstralBeam"

/** Headline of the empty transcript when the mount options give none. */
export const DEFAULT_EMPTY_HEADLINE = "Ask the assistant"

/** Subtitle of the empty transcript when the mount options give none. */
export const DEFAULT_EMPTY_DESCRIPTION =
  "Ask a question or describe what you want to do in this app."

/** Base URL of the AstralBeam API when the mount options give none; versioned routes hang off it. */
export const DEFAULT_API_URL = "https://astralbeam.ai/api"

/** Host endpoint that mints chat JWTs when the mount options give none. */
export const DEFAULT_CHAT_AUTH_TOKEN_URL = "/api/astralbeam/token"

/** Mount options owned by the session when a host supplies its own chat. */
export const CHAT_SESSION_OPTION_KEYS = [
  "agentId",
  "threadId",
  "placementKey",
  "quickReplies",
  "apiUrl",
  "fetchAstralBeamToken",
  "tools",
  "debug",
] as const

/** Color scheme used when the mount options and the React prop give none. */
export const DEFAULT_COLOR_SCHEME = "system"

/**
 * Class on the widget container the loader creates. `src/styles.css` paints the palette through
 * it rather than through `:host`: the container is where `.dark` is toggled, so `:host` would
 * resolve `--background` from the light block in either theme. Keep the two in sync by hand.
 */
export const WIDGET_CONTAINER_CLASS = "astralbeam-root"

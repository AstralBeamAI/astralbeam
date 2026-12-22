import { cloneAndDeepFreezeJson, type SchemaInput, toolDefinition } from "@tanstack/ai/client"
import type {
  JsonSchemaObject,
  ParametersSchema,
  ToolDefinition as HostToolDefinition,
  ToolExecutionContext,
  WidgetDefinition,
} from "../lib/types.ts"
import type { DebugLogger } from "../lib/debug.ts"
import { ASK_QUESTIONNAIRE_TOOL, RENDER_WIDGET_TOOL } from "./protocol.ts"
import type { RenderWidgetInput } from "./types.ts"
import { toJsonSchema, validateParameters } from "./schema.ts"

type RenderWidget = (
  input: RenderWidgetInput,
  toolCallId: string,
) => Promise<{ widget: string; rendered: boolean }>

/** What declaring a widget to the agent needs; `render` stays with whoever draws it. */
export type WidgetDeclaration = Pick<WidgetDefinition, "description" | "parameters">
type HostExecutionGuard = (
  name: string,
  declaration: HostToolDefinition,
  toolCallId?: string,
) => () => HostToolDefinition
export const HOST_TOOL_NOT_EXECUTED = Symbol("Host tool was not executed")

/** The full tool set declared to the agent; `render_widget` only when widgets are registered. */
export function buildAgentTools(
  widgets: Record<string, WidgetDeclaration>,
  hostTools: Record<string, HostToolDefinition>,
  renderWidget: RenderWidget,
  debug?: DebugLogger,
  guardHostExecution?: HostExecutionGuard,
) {
  return [
    ...(Object.keys(widgets).length > 0 ? [buildRenderWidgetTool(widgets, renderWidget)] : []),
    buildAskQuestionnaireTool(),
    ...buildHostTools(hostTools, debug, guardHostExecution),
  ]
}

// Declares the registered widgets to the agent as one `render_widget` tool whose
// description carries the per-widget catalog; `render` is the chat widget's DOM side.
function buildRenderWidgetTool(widgets: Record<string, WidgetDeclaration>, render: RenderWidget) {
  const catalog = Object.entries(widgets)
    .map(
      ([name, { description, parameters }]) =>
        `- ${name}: ${description} Props schema: ${JSON.stringify(toJsonSchema(parameters))}`,
    )
    .join("\n")
  return toolDefinition({
    name: RENDER_WIDGET_TOOL,
    description:
      "Render one of the host application's own UI widgets inline in the " +
      "conversation. The widget appears in the transcript at the point of the call, so prefer " +
      "it over describing the same information in text. Available widgets:\n" +
      catalog,
    inputSchema: {
      type: "object",
      properties: {
        widget: {
          type: "string",
          enum: Object.keys(widgets),
          description: "Name of the widget to render.",
        },
        props: {
          type: "object",
          description: "Props for the widget, matching its props schema.",
        },
      },
      required: ["widget"],
    } satisfies JsonSchemaObject,
  }).client((input, context) => render(input as RenderWidgetInput, context?.toolCallId ?? ""))
}

// Declared without an execute function on purpose: the call stays pending while the
// questionnaire renders, and the user's submission resolves it through `addToolResult`.
function buildAskQuestionnaireTool() {
  return toolDefinition({
    name: ASK_QUESTIONNAIRE_TOOL,
    description:
      "Ask the user a short structured questionnaire rendered inline in the chat. " +
      "Use it when the next step genuinely depends on their choices instead of asking in prose. " +
      "The call stays pending until the user submits; their answers arrive as the tool output. " +
      "Skipped optional questions come back with an empty answers array. An output with " +
      "skipped: true means the user dismissed the questionnaire by continuing the conversation " +
      "instead — do not re-ask; address their next message.",
    inputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          minItems: 1,
          description: "Questions shown one at a time, in order.",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Unique key identifying the question." },
              title: { type: "string", description: "The question itself." },
              description: { type: "string", description: "Optional helper text." },
              required: { type: "boolean", description: "Whether an answer is mandatory." },
              multiple: {
                type: "boolean",
                description: "Whether several choices may be selected.",
              },
              choices: {
                type: "array",
                minItems: 1,
                items: {
                  type: "object",
                  properties: {
                    value: { type: "string" },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["value", "label"],
                },
              },
              input: {
                type: "object",
                description: "Optional free-form alternative to the fixed choices.",
                properties: {
                  label: { type: "string" },
                  placeholder: { type: "string" },
                },
                required: ["label", "placeholder"],
              },
            },
            required: ["name", "title", "choices"],
          },
        },
      },
      required: ["items"],
    } satisfies JsonSchemaObject,
  }).client()
}

export async function executeHostTool(
  name: string,
  parameters: ParametersSchema | undefined,
  input: Record<string, unknown>,
  context: ToolExecutionContext,
  resolve: () => HostToolDefinition,
  start?: () => void,
) {
  context.signal?.throwIfAborted()
  const validated = await validateParameters(parameters, input)
  if (validated === null) throw new Error(`Input for tool "${name}" failed schema validation`)
  context.signal?.throwIfAborted()
  const current = resolve()
  start?.()
  const output = await current.execute(validated, context)
  try {
    return cloneAndDeepFreezeJson(output)
  } catch {
    throw new Error(
      `Tool "${name}" ran, but its result is not JSON-compatible. Its changes may already be applied. Read current state before retrying. Return plain JSON values and omit undefined fields.`,
    )
  }
}

/** Wraps declared host tools, resolving current callbacks through the session's execution guard. */
function buildHostTools(
  tools: Record<string, HostToolDefinition>,
  debug?: DebugLogger,
  guardHostExecution?: HostExecutionGuard,
) {
  return Object.entries(tools).map(([name, tool]) =>
    toolDefinition({
      name,
      description: tool.description,
      inputSchema: toJsonSchema(tool.parameters) as SchemaInput,
      ...(tool.metadata ? { metadata: tool.metadata } : {}),
    }).client(async (input: unknown, context) => {
      let started = false
      try {
        const resolve = guardHostExecution?.(name, tool, context?.toolCallId)
        debug?.("tool", `executing host tool "${name}"`, { input })
        const output = await executeHostTool(
          name,
          tool.parameters,
          (input ?? {}) as Record<string, unknown>,
          { signal: context?.abortSignal, toolCallId: context?.toolCallId },
          resolve ?? (() => tool),
          () => {
            started = true
          },
        )
        debug?.("tool", `host tool "${name}" returned`, { output })
        return output
      } catch (error) {
        debug?.("error", `host tool "${name}" threw`, { error })
        const failure = error instanceof Error ? error : new Error(String(error))
        if (!started) Object.assign(failure, { [HOST_TOOL_NOT_EXECUTED]: true })
        throw failure
      }
    }),
  )
}

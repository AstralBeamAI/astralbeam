import { AstralBeamChat, type ToolDefinition } from "@astralbeam/sdk/react"
import { useCallback, useRef, type ComponentProps } from "react"
import { TodoCard } from "@/components/todo-card.tsx"
import { useTodos } from "@/hooks/use-todos.ts"
import { ASTRALBEAM_API_URL, CHAT_AGENT_ID, CHAT_TITLE } from "@/lib/config.ts"

const openTaskStarters = [
  { label: "Review my tasks", text: "Show me my open tasks and their current status." },
  {
    label: "Help me prioritize",
    text: "Help me decide which of my open tasks to tackle next.",
  },
  {
    label: "Suggest a plan",
    text: "Suggest a plan for my open tasks. Show me the plan before changing anything.",
  },
] as const

const planningStarters = [
  {
    label: "Plan my next tasks",
    text: "Ask me about my next goal and help me break it into tasks.",
  },
] as const
const completedTaskStarters = [
  { label: "Recap completed tasks", text: "Summarize the tasks I've completed." },
  ...planningStarters,
] as const

export function TodosAssistant(
  props: Pick<ComponentProps<typeof AstralBeamChat>, "colorScheme" | "theme" | "debug" | "onClose">,
) {
  const { todos, getTodos, createTodo, updateTodo, deleteTodo, toggleTodo } = useTodos()
  const conversationStarters = todos.some((todo) => !todo.completed)
    ? openTaskStarters
    : todos.length
      ? completedTaskStarters
      : planningStarters
  const sidebar = useRef<HTMLElement>(null)
  const resizeContainer = useCallback(() => sidebar.current?.parentElement ?? null, [])
  const tools: Record<string, ToolDefinition> = {
    get_todos: {
      metadata: { title: "List the todos" },
      description: "List every todo with its id, text, and completed flag.",
      execute: () => ({ todos: getTodos() }),
    },
    create_todo: {
      metadata: { title: "Create a todo" },
      description: "Create a new todo and append it to the list.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "What needs to be done" },
          completed: {
            type: "boolean",
            description: "Whether it starts out done. Defaults to false.",
          },
        },
        required: ["text"],
      },
      execute: (input) => ({ created: createTodo(input) }),
    },
    update_todo: {
      metadata: { title: "Update a todo" },
      description: "Update a todo's text, its completed flag, or both, by its id.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "Id of the todo to update" },
          text: { type: "string", description: "Replacement text; omit to keep the current one" },
          completed: {
            type: "boolean",
            description: "New completed state; omit to keep the current one",
          },
        },
        required: ["id"],
      },
      execute: (input) => ({ updated: updateTodo(input) }),
    },
    delete_todo: {
      metadata: { title: "Delete a todo" },
      description: "Delete a todo from the list by its id.",
      parameters: {
        type: "object",
        properties: { id: { type: "number", description: "Id of the todo to delete" } },
        required: ["id"],
      },
      execute: (input) => ({ deleted: deleteTodo(input) }),
    },
  }

  return (
    <aside ref={sidebar} className="chat-sidebar">
      <AstralBeamChat
        {...props}
        agentId={CHAT_AGENT_ID}
        apiUrl={ASTRALBEAM_API_URL}
        title={CHAT_TITLE}
        resizeContainer={resizeContainer}
        emptyHeadline="What would you like to get done?"
        emptyDescription="Try asking to list your tasks, add a new task, or mark one complete."
        conversationStarters={conversationStarters}
        tools={tools}
        widgets={{
          todoCard: {
            description: "A single todo from the host app, addressed by its id",
            parameters: {
              type: "object",
              properties: {
                id: { type: "number", description: "Id of the todo to render" },
                highlight: {
                  type: "boolean",
                  description: "Make the todo stand out in the conversation",
                },
              },
              required: ["id"],
            },
            render: ({ id, highlight }) => {
              const todo = todos.find((entry) => entry.id === Number(id))
              return (
                todo && (
                  <TodoCard
                    todo={todo}
                    highlight={Boolean(highlight)}
                    onToggle={() => toggleTodo(todo.id)}
                  />
                )
              )
            },
          },
        }}
        sandboxPanel
      />
    </aside>
  )
}

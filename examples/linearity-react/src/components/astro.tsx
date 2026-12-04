import { AstralBeamChat, type AstralBeamChatProps, defineWidget } from "@astralbeam/sdk/react"
import { ArrowUpRightIcon, CheckIcon, StarFourIcon } from "@phosphor-icons/react"
import { useParams } from "@tanstack/react-router"
import { useMemo } from "react"
import { z } from "zod"
import { type Issue, type Workspace } from "@/lib/model.ts"
import { demoStore } from "@/lib/store.ts"
import { Avatar, PriorityIcon, StatusIcon } from "./issue-bits.tsx"

const workspaceStarters = [
  {
    label: "Triage open issues",
    text: "Which open issues in this workspace need attention first, and why?",
  },
  { label: "Summarize recent activity", text: "Summarize recent activity in this workspace." },
] as const

export function Astro({
  tools,
  visitorId,
  workspace,
  resizeContainer,
  onOpen,
  onClose,
}: {
  tools: AstralBeamChatProps["tools"]
  visitorId: string
  workspace: Workspace
  resizeContainer?: (() => HTMLElement | null) | undefined
  onOpen: (issue: Issue) => void
  onClose: () => void
}) {
  const issueId = useParams({
    from: "/$workspaceId/issues_/$issueId",
    shouldThrow: false,
    select: (params) => params.issueId,
  })
  const issue = issueId && workspace.issues.find((entry) => entry.id === issueId)
  const issueKey = issue ? `${workspace.prefix}-${issue.number}` : undefined
  const starters = useMemo(
    () =>
      issueKey
        ? [
            {
              label: `Summarize ${issueKey}`,
              text: `Summarize ${issueKey}, including its status, priority, and owner.`,
            },
            ...workspaceStarters,
          ]
        : workspaceStarters,
    [issueKey],
  )
  return (
    <AstralBeamChat
      apiUrl={import.meta.env.VITE_ASTRALBEAM_API_URL || "https://astralbeam.ai/api"}
      agentId={import.meta.env.VITE_ASTRALBEAM_AGENT_ID || undefined}
      fetchAstralBeamToken={{
        url: "/api/astralbeam/token",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspaceId: workspace.id, visitorId }),
      }}
      tools={tools}
      resizeContainer={resizeContainer}
      title="Astro"
      onClose={onClose}
      showConversationTitle
      header={
        <div className="astro-header">
          <span className="astro-avatar">
            <StarFourIcon size={19} weight="fill" />
          </span>
          <div>
            <strong>Astro</strong>
            <span>
              {workspace.name} · {workspace.issues.length} issues
            </span>
          </div>
        </div>
      }
      colorScheme="light"
      theme={{
        light: {
          "--background": "#fcfcfd",
          "--foreground": "#242432",
          "--primary": "#5b50c8",
          "--primary-foreground": "#ffffff",
          "--muted": "#f3f3f6",
          "--muted-foreground": "#606070",
          "--border": "#d9d9e3",
          "--ring": "#6965d8",
          "--radius": "0.75rem",
        },
      }}
      emptyHeadline="Try asking me"
      emptyDescription="I work with the issues in your current workspace."
      conversationStarters={starters}
      widgets={{
        issueCard: defineWidget({
          description:
            "Show a live issue card in chat after creating, changing, or discussing an issue. Uses the issue's opaque UUID.",
          parameters: z.object({ id: z.uuid() }),
          render: ({ id }) => {
            const issue = workspace.issues.find((entry) => entry.id === id)
            return issue ? (
              <button type="button" className="astro-issue-card" onClick={() => onOpen(issue)}>
                <span>
                  <StatusIcon status={issue.status} />
                  {workspace.prefix}-{issue.number}
                  <ArrowUpRightIcon size={14} />
                </span>
                <strong>{issue.title}</strong>
                <div className="astro-card-details">
                  <span>
                    <StatusIcon status={issue.status} />
                    {issue.status}
                  </span>
                  <span>
                    <PriorityIcon priority={issue.priority} />
                    {issue.priority}
                  </span>
                </div>
                <div className="astro-card-owner">
                  <Avatar
                    member={workspace.members.find((member) => member.id === issue.assigneeId)}
                    small
                  />
                  <span>
                    {workspace.members.find((member) => member.id === issue.assigneeId)?.name ??
                      "Unassigned"}
                  </span>
                  <span className="spacer" />
                  <small>Open issue</small>
                </div>
              </button>
            ) : (
              <p>This issue was removed.</p>
            )
          },
        }),
        assigneePicker: defineWidget({
          description:
            "Show an interactive owner picker for an issue. Use when the user wants to choose an assignee in chat. The buttons immediately assign the selected workspace member and update the issue page. Pass the issue's opaque UUID.",
          parameters: z.object({ id: z.uuid() }),
          render: ({ id }) => {
            const issue = workspace.issues.find((entry) => entry.id === id)
            if (!issue) return <p>This issue was removed.</p>
            const owner = workspace.members.find((member) => member.id === issue.assigneeId)
            return (
              <section className="astro-assignee-picker" aria-label="Choose an issue owner">
                <span className="eyebrow">
                  {workspace.prefix}-{issue.number} / OWNER
                </span>
                <h3>Who should take this?</h3>
                <div className="assignee-options">
                  {workspace.members.map((member) => (
                    <button
                      type="button"
                      key={member.id}
                      aria-label={`Assign to ${member.name}`}
                      aria-pressed={issue.assigneeId === member.id}
                      onClick={() =>
                        demoStore.update(workspace.id, issue.id, { assigneeId: member.id })
                      }
                    >
                      <Avatar member={member} small />
                      <span>{member.name}</span>
                      {issue.assigneeId === member.id && <CheckIcon size={14} />}
                    </button>
                  ))}
                </div>
                <p>
                  {owner ? (
                    <>
                      <CheckIcon size={14} /> Assigned to {owner.name}
                    </>
                  ) : (
                    "Choose a teammate to assign this issue."
                  )}
                </p>
              </section>
            )
          },
        }),
      }}
    />
  )
}

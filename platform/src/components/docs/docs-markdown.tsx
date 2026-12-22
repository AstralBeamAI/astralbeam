import {
  Markdown,
  type MarkdownComponentProps,
  type MarkdownComponents,
} from "@tanstack/markdown/react"
import { Link } from "@tanstack/react-router"
import type { MarkdownInput } from "@tanstack/markdown"
import { cn } from "cn"
import { createElement, type ReactNode } from "react"
import { ScrollArea } from "@base-ui/react/scroll-area"
import { TabsContent } from "@/components/ui/tabs"
import { TooltipProvider } from "@/components/ui/tooltip"

import { docsHighlightCss, docsHighlightMarkdownCode } from "./highlight"
import { DocsCodeBlock } from "./docs-code-block"
import { DocsCodeTabs } from "./docs-code-tabs"

// Tailwind's preflight drops heading sizes, list markers, and block margins, so each element the
// renderer emits is restyled here rather than through a typography plugin.
const docsTagClasses: Record<string, string> = {
  p: "my-3 max-w-prose leading-7 first:mt-0 last:mb-0",
  h1: "mb-4 scroll-mt-20 font-heading text-3xl font-semibold tracking-tight",
  h2: "mt-10 mb-3 scroll-mt-20 border-b pb-2 font-heading text-xl font-semibold tracking-tight",
  h3: "mt-8 mb-2 scroll-mt-20 font-heading text-lg font-semibold",
  h4: "mt-6 mb-2 scroll-mt-20 font-heading text-base font-semibold",
  h5: "mt-6 mb-2 scroll-mt-20 font-heading text-base font-medium",
  h6: "mt-6 mb-2 scroll-mt-20 font-heading text-base font-medium",
  ul: "my-3 list-disc space-y-1.5 ps-6",
  ol: "my-3 list-decimal space-y-1.5 ps-6",
  li: "marker:text-muted-foreground [&>ol]:my-1 [&>ul]:my-1",
  blockquote: "my-3 border-s-2 ps-4 text-muted-foreground italic",
  code: "rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[0.85em]",
  figcaption: "sr-only",
  img: "my-6 h-auto max-w-full border",
  hr: "my-6",
  thead: "border-b",
  th: "px-4 py-3 text-start align-top font-medium whitespace-nowrap",
  td: "border-t px-4 py-3 align-top",
  strong: "font-medium",
  del: "line-through",
}

const docsStyledTags = Object.fromEntries(
  Object.entries(docsTagClasses).map(([tag, className]) => [
    tag,
    ({
      children,
      id,
      className: extraClassName,
      ...props
    }: {
      children?: ReactNode
      id?: string
      className?: string
    }) =>
      createElement(
        tag,
        { ...props, id, className: cn(className, extraClassName) },
        /^h[2-6]$/.test(tag) && id ? (
          <a
            href={`#${id}`}
            className="inline-flex max-w-full items-baseline gap-2 rounded-sm text-inherit no-underline hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            <span className="min-w-0">{children}</span>
            <span aria-hidden="true" className="text-base font-normal text-muted-foreground">
              #
            </span>
          </a>
        ) : (
          children
        ),
      ),
  ]),
)

const docsLinkClass = "font-medium text-primary underline underline-offset-4"

function DocsMarkdownTable(props: MarkdownComponentProps<"table">) {
  return (
    <ScrollArea.Root className="relative my-4 min-w-0 border">
      <ScrollArea.Viewport
        role="region"
        aria-label="Reference table"
        className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        <ScrollArea.Content>
          <table
            {...props}
            className="w-full border-collapse text-sm/6 has-[th:nth-child(3)]:min-w-2xl"
          />
        </ScrollArea.Content>
      </ScrollArea.Viewport>
      <ScrollArea.Scrollbar orientation="horizontal" className="m-1 h-1.5 rounded-full bg-muted">
        <ScrollArea.Thumb className="rounded-full bg-muted-foreground" />
      </ScrollArea.Scrollbar>
    </ScrollArea.Root>
  )
}

// Relative Markdown links stay readable on GitHub and navigate to rendered docs in Platform.
export function DocsMarkdown({
  markdown,
  sectionSlug,
}: {
  markdown: MarkdownInput
  sectionSlug: string
}) {
  const components: MarkdownComponents = {
    ...docsStyledTags,
    img: ({ className, ...props }) => (
      <img
        {...props}
        alt={props.alt ?? ""}
        {...(props.src === "/docs/quickstart-preview.png" ? { width: 900, height: 360 } : {})}
        className={cn(docsTagClasses.img, className)}
      />
    ),
    pre: DocsCodeBlock,
    "md-comment-component": DocsCodeTabs,
    "md-tab-panel": ({
      children,
      "data-tab-slug": slug,
    }: {
      children?: ReactNode
      "data-tab-slug": string
    }) => (
      <TabsContent value={slug} className="min-w-0 text-base/7 [&>figure>div]:mt-2">
        {children}
      </TabsContent>
    ),
    table: DocsMarkdownTable,
    a: ({ href, children, ...props }: MarkdownComponentProps<"a">) => {
      const relative = href?.match(/^(?:\.\/|\.\.\/([\w-]+)\/)([\w-]+)\.md(?:#(.*))?$/)
      if (relative) {
        return (
          <Link
            to="/docs/$section/$page"
            params={{ section: relative[1] ?? sectionSlug, page: relative[2]! }}
            hash={relative[3] ?? ""}
            title={props.title}
            className={docsLinkClass}
          >
            {children}
          </Link>
        )
      }
      const external = props.download === undefined && /^(?:https?:)?\/\//i.test(href ?? "")
      return (
        <a
          {...props}
          href={href}
          className={docsLinkClass}
          target={external ? "_blank" : undefined}
          rel={external ? "noopener noreferrer" : undefined}
        >
          {children}
        </a>
      )
    },
  }
  return (
    <TooltipProvider>
      <div className="docs-markdown leading-7">
        <style>{docsHighlightCss}</style>
        <Markdown components={components} highlighter={docsHighlightMarkdownCode}>
          {markdown}
        </Markdown>
      </div>
    </TooltipProvider>
  )
}

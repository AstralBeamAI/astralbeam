import type { SandboxFs } from "@tanstack/ai-sandbox"

export const SANDBOX_MAX_PAGE_LINES = 2_000

const maxListedEntries = 200
const maxReadCharacters = 40_000

export function formatSandboxListing(entries: Awaited<ReturnType<SandboxFs["list"]>>) {
  return {
    entries: entries.slice(0, maxListedEntries).map(({ name, type }) => ({ name, type })),
    truncated: entries.length > maxListedEntries,
  }
}

export function formatSandboxTextPage(page: {
  text: string
  offset: number
  nextOffset: number
  totalLines: number | undefined
}) {
  const clamped = clampSandboxText(page.text, maxReadCharacters)
  const more = page.totalLines === undefined || page.nextOffset <= page.totalLines
  return {
    content: clamped.text,
    offset: page.offset,
    truncated: clamped.truncated || more,
    ...(more ? { nextOffset: page.nextOffset } : {}),
    ...(page.totalLines === undefined ? {} : { totalLines: page.totalLines }),
  }
}

/** Elide the middle, not the tail: a failing command's reason is usually its last line. */
export function clampSandboxText(
  text: string,
  maximum: number,
): { text: string; truncated: boolean } {
  if (text.length <= maximum) return { text, truncated: false }
  const half = Math.floor(maximum / 2)
  const omitted = text.length - half * 2
  return {
    text: `${text.slice(0, half)}\n…[${omitted} characters omitted]…\n${text.slice(-half)}`,
    truncated: true,
  }
}

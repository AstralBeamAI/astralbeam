import type { SandboxCommandRun } from "../../core/types.ts"
import { SandboxCodeBlock } from "./sandbox-code.tsx"

/**
 * One command's terminal session: the command itself, then its output. Providers whose blocking
 * exec has no separate stderr channel return everything on stdout, so `stderr` only gets a block
 * of its own when it actually has something in it.
 */
export function SandboxCommandLog({ run }: { run: SandboxCommandRun }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <SandboxCodeBlock caption="Command" language="bash">{`$ ${run.command}`}</SandboxCodeBlock>
      {run.finished && !run.timedOut && (
        <SandboxCodeBlock caption="Output" language="ansi" emptyLabel="No output">
          {run.stdout}
        </SandboxCodeBlock>
      )}
      {run.finished && run.stderr.length > 0 && (
        <SandboxCodeBlock caption="Error output" language="ansi" tone="error">
          {run.stderr}
        </SandboxCodeBlock>
      )}
      {!run.finished && <p className="text-xs text-muted-foreground italic">Still running…</p>}
    </div>
  )
}

import { type ComponentProps, useCallback, useRef } from "react"
import { cn } from "cn"
import { WIDGET_CONTAINER_CLASS } from "../../lib/constants.ts"
import { Button } from "./ui/button"
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip"

export function TooltipButton({
  tooltip,
  tooltipClassName,
  className,
  "aria-label": ariaLabel = tooltip,
  ...props
}: ComponentProps<typeof Button> & { tooltip: string | undefined; tooltipClassName?: string }) {
  const container = useRef<HTMLElement | null>(null)
  const setTrigger = useCallback((element: HTMLElement | null) => {
    container.current =
      element?.closest(`[data-slot=chat], [data-slot=mcp-servers], .${WIDGET_CONTAINER_CLASS}`) ??
      null
  }, [])
  const button = (
    <Button
      aria-label={ariaLabel}
      className={cn("any-pointer-coarse:min-h-8 any-pointer-coarse:min-w-8", className)}
      {...props}
    />
  )
  if (!tooltip) return button
  return (
    <Tooltip>
      <TooltipTrigger ref={setTrigger} render={button} />
      <TooltipContent container={container} className={tooltipClassName} dir="auto">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  )
}

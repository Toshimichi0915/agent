import { cn } from "cn"
import { Loader2Icon } from "lucide-react"

function Spinner({ className, decorative, ...props }: React.ComponentProps<"svg"> & { decorative?: boolean }) {
  return (
    <Loader2Icon
      data-slot="spinner"
      {...(decorative ? { "aria-hidden": true } : { role: "status", "aria-label": "Loading" })}
      className={cn("size-4 shrink-0 animate-spin motion-reduce:animate-none", className)}
      {...props}
    />
  )
}

export { Spinner }

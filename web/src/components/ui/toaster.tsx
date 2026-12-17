import { CircleCheckIcon, InfoIcon, OctagonXIcon, XIcon } from "lucide-react"
import { Toast as ToastPrimitive } from "radix-ui"

import { Spinner } from "@/components/ui/spinner"
import { dismissToast, useToasts, type ToastKind } from "@/lib/toast"

const ICON: Record<ToastKind | "pending", React.ReactNode> = {
  success: <CircleCheckIcon className="text-emerald-600 dark:text-emerald-400" />,
  error: <OctagonXIcon className="text-destructive" />,
  message: <InfoIcon className="text-muted-foreground" />,
  pending: <Spinner decorative className="text-muted-foreground" />,
}

export function Toaster() {
  const toasts = useToasts((s) => s.toasts)
  return (
    <ToastPrimitive.Provider label="Notification" swipeDirection="up">
      {toasts.map((t) => (
        <ToastPrimitive.Root
          key={t.id}
          type={t.kind === "error" ? "foreground" : "background"}
          duration={t.kind === "pending" ? Infinity : t.kind === "error" ? 8000 : 4000}
          onOpenChange={(open) => !open && dismissToast(t.id)}
          className="pointer-events-auto flex animate-in items-start gap-2.5 rounded-xl bg-popover py-3 pr-2 pl-3.5 text-sm text-popover-foreground shadow-lg ring-1 ring-foreground/10 fade-in-0 slide-in-from-top-2 [&_svg]:size-4 [&_svg]:shrink-0"
        >
          <span className="mt-0.5">{ICON[t.kind]}</span>
          <ToastPrimitive.Description className="min-w-0 flex-1 leading-snug wrap-break-word">{t.text}</ToastPrimitive.Description>
          <ToastPrimitive.Close
            aria-label="Dismiss"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
          >
            <XIcon />
          </ToastPrimitive.Close>
        </ToastPrimitive.Root>
      ))}
      <ToastPrimitive.Viewport className="fixed top-14 left-1/2 z-100 flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 flex-col gap-2 outline-none lg:top-4" />
    </ToastPrimitive.Provider>
  )
}

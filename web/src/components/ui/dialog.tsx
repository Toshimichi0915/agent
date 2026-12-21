import { cn } from "cn"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"
import * as React from "react"

import { Button } from "@/components/ui/button"
import { focusOrHeir } from "@/lib/focus"

const openers = new WeakMap<EventTarget, HTMLElement | null>()
const CLOSING = "[role=dialog][data-state=closed],[role=alertdialog][data-state=closed]"

let outside: Element | null = null
document.addEventListener("focusin", (e) => {
  if (e.target instanceof Element && !e.target.closest("[role=dialog],[role=alertdialog]")) outside = e.target
})

function remember(content: EventTarget, from: Element | null) {
  let el = from
  for (let menu = el?.closest("[role=menu]"); menu; menu = el?.closest("[role=menu]")) el = document.getElementById(menu.getAttribute("aria-labelledby") ?? "")
  const closing = !el || el === document.body || el.closest(CLOSING) ? document.querySelector(CLOSING) : null
  openers.set(content, (closing && openers.get(closing)) ?? (el as HTMLElement | null))
}

const rememberOpener = (content: HTMLElement | null) => {
  if (content?.contains(document.activeElement)) remember(content, outside)
}
const returnFocus = (e: Event) => focusOrHeir(openers.get(e.currentTarget!))

const OpenChange = React.createContext<((open: boolean) => void) | undefined>(undefined)

type ContentHandlers = Pick<React.ComponentProps<typeof DialogPrimitive.Content>, "onEscapeKeyDown" | "onOpenAutoFocus" | "onCloseAutoFocus">

function useContentProps({ onEscapeKeyDown, onOpenAutoFocus, onCloseAutoFocus }: ContentHandlers) {
  const onOpenChange = React.useContext(OpenChange)
  const onEscape = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) e.preventDefault()
    else onEscapeKeyDown?.(e)
  }
  return {
    ref: rememberOpener,
    onOpenAutoFocus: (e: Event) => {
      remember(e.currentTarget!, document.activeElement)
      onOpenAutoFocus?.(e)
    },
    onCloseAutoFocus: (e: Event) => {
      onCloseAutoFocus?.(e)
      if (!e.defaultPrevented) returnFocus(e)
    },
    onEscapeKeyDown: onEscape,
    // Radix gives Escape only to the layer that opened last, which can be a toast, so the dialog that has the focus listens as well.
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key !== "Escape" || e.defaultPrevented || !e.currentTarget.contains(e.target as Node)) return
      onEscape(e.nativeEvent)
      if (e.nativeEvent.defaultPrevented) return
      e.preventDefault()
      onOpenChange?.(false)
    },
  }
}

function Dialog({ ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return (
    <OpenChange value={props.onOpenChange}>
      <DialogPrimitive.Root data-slot="dialog" {...props} />
    </OpenChange>
  )
}

function DialogTrigger({ ...props }: React.ComponentProps<typeof DialogPrimitive.Trigger>) {
  return <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />
}

function DialogPortal({ ...props }: React.ComponentProps<typeof DialogPrimitive.Portal>) {
  return <DialogPrimitive.Portal data-slot="dialog-portal" {...props} />
}

function DialogClose({ ...props }: React.ComponentProps<typeof DialogPrimitive.Close>) {
  return <DialogPrimitive.Close data-slot="dialog-close" {...props} />
}

function DialogOverlay({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) {
  return (
    <DialogPrimitive.Overlay
      data-slot="dialog-overlay"
      className={cn(
        "fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
        className,
      )}
      {...props}
    />
  )
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  onEscapeKeyDown,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & {
  showCloseButton?: boolean
}) {
  const contentProps = useContentProps({ onEscapeKeyDown, onOpenAutoFocus, onCloseAutoFocus })
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        {...contentProps}
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-sm data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close data-slot="dialog-close" asChild>
            <Button variant="ghost" className="absolute top-2 right-2" size="icon-sm">
              <XIcon />
              <span className="sr-only">Close</span>
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPortal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="dialog-header" className={cn("flex min-w-0 flex-col gap-2", className)} {...props} />
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: React.ComponentProps<"div"> & {
  showCloseButton?: boolean
}) {
  return (
    <div
      data-slot="dialog-footer"
      className={cn("-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end", className)}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.Close asChild>
          <Button variant="outline">Close</Button>
        </DialogPrimitive.Close>
      )}
    </div>
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title data-slot="dialog-title" className={cn("pr-7 text-base leading-snug font-medium [overflow-wrap:anywhere]", className)} {...props} />
  )
}

function DialogDescription({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm [overflow-wrap:anywhere] text-muted-foreground *:[a]:underline *:[a]:underline-offset-3 *:[a]:hover:text-foreground", className)}
      {...props}
    />
  )
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogPortal,
  DialogTitle,
  DialogTrigger,
  OpenChange,
  returnFocus,
  useContentProps,
}

import RFB from "@novnc/novnc"
import { cn } from "cn"
import * as React from "react"

import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { coarsePointer } from "@/hooks/use-mobile"
import { loginVmTicket } from "@/lib/actions"
import type { ID } from "@/lib/types"

type State = "connecting" | "connected" | "reconnecting" | "closed"

const KEYS: Record<string, number> = { Backspace: 0xff08, Enter: 0xff0d }

export default function VncScreen({ id, onClosed, exitTo }: { id: ID; onClosed: () => void; exitTo: React.RefObject<HTMLElement | null> }) {
  const host = React.useRef<HTMLDivElement>(null)
  const screen = React.useRef<RFB | null>(null)
  const typing = React.useRef<HTMLInputElement>(null)
  const [state, setState] = React.useState<State>("connecting")
  const [fit, setFit] = React.useState(() => window.innerWidth >= 768)
  React.useEffect(() => {
    if (state === "closed") onClosed()
  }, [state, onClosed])

  React.useEffect(() => {
    let rfb: RFB | null = null
    let stopped = false
    let attempts = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const retry = () => {
      if (stopped) return
      setState("reconnecting")
      timer = setTimeout(() => void connect(), Math.min(5000, 400 * 2 ** attempts++))
    }
    const connect = async () => {
      const ticket = await loginVmTicket(id)
      if (stopped || !host.current) return
      if (!ticket.ok) {
        if (ticket.code !== "not_found") return retry()
        return setState("closed")
      }
      const url = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/login-vms/${id}/vnc`
      const link = new RFB(host.current, url, { wsProtocols: ["hortus.vnc", ticket.value] })
      rfb = screen.current = link
      link.background = "transparent"
      link.focusOnClick = document.activeElement !== typing.current
      link.addEventListener("connect", () => {
        attempts = 0
        setState("connected")
      })
      link.addEventListener("disconnect", () => {
        if (rfb === link) rfb = null
        retry()
      })
    }
    void connect()
    return () => {
      stopped = true
      clearTimeout(timer)
      rfb?.disconnect()
    }
  }, [id])

  React.useEffect(() => {
    const link = screen.current
    if (!link) return
    link.scaleViewport = fit
    link.clipViewport = !fit
    link.dragViewport = !fit
  }, [fit, state])

  const forward = (field: HTMLInputElement) => {
    for (const char of field.value) {
      const point = char.codePointAt(0)!
      screen.current?.sendKey(point <= 0xff ? point : 0x01000000 | point, "")
    }
    field.value = ""
  }

  return (
    <div className="space-y-2">
      <div className="relative overflow-hidden rounded-lg border bg-neutral-900 focus-within:ring-2 focus-within:ring-ring">
        <div
          ref={host}
          data-vnc-screen=""
          role="application"
          aria-label="Sign-in browser screen. Press Shift+Escape to move the keyboard out of it."
          tabIndex={0}
          className={cn("w-full outline-none", fit ? "aspect-[16/10]" : "aspect-[4/5] sm:aspect-[16/10]")}
          onFocus={(e) => e.target === e.currentTarget && screen.current?.focus()}
          onKeyDownCapture={(e) => {
            if (e.key !== "Escape" || !e.shiftKey) return
            e.stopPropagation()
            e.preventDefault()
            exitTo.current?.focus()
          }}
        />
        {coarsePointer() && (
          <input
            ref={typing}
            aria-label="Type into the sign-in browser"
            className="sr-only text-base"
            autoCapitalize="off"
            autoCorrect="off"
            autoComplete="off"
            spellCheck={false}
            onFocus={() => screen.current && (screen.current.focusOnClick = false)}
            onBlur={() => screen.current && (screen.current.focusOnClick = true)}
            onInput={(e) => !(e.nativeEvent as InputEvent).isComposing && forward(e.currentTarget)}
            onCompositionEnd={(e) => forward(e.currentTarget)}
            onKeyDown={(e) => {
              const keysym = !e.nativeEvent.isComposing && KEYS[e.key]
              if (!keysym) return
              e.preventDefault()
              screen.current?.sendKey(keysym, e.key)
            }}
          />
        )}
        {state !== "connected" && (
          <p role="status" className="absolute inset-0 flex items-center justify-center gap-2 bg-neutral-900/80 text-sm text-neutral-100">
            {state !== "closed" && <Spinner decorative className="size-4" />}
            {state === "connecting"
              ? "Connecting to the browser…"
              : state === "reconnecting"
                ? "Connection lost. Reconnecting…"
                : "The sign-in browser has closed."}
          </p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Button type="button" variant="outline" size="sm" onClick={() => setFit(!fit)}>
          {fit ? "Actual size" : "Fit to width"}
        </Button>
        {coarsePointer() && (
          <Button type="button" variant="outline" size="sm" onClick={() => typing.current?.focus()}>
            Show keyboard
          </Button>
        )}
        {!fit && "Drag the screen to move around the page."}
      </div>
    </div>
  )
}

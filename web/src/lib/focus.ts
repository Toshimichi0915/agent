import * as React from "react"

const heirs = new WeakMap<Element, HTMLElement>()

export function focusOrHeir(el: HTMLElement | null | undefined) {
  const seen = new Set<HTMLElement>()
  while (el && !el.isConnected && !seen.has(el)) {
    seen.add(el)
    el = heirs.get(el)
  }
  if (el && !el.isConnected) el = document.getElementById("main")
  if (!el) return
  if (el.tabIndex < 0) el.tabIndex = -1
  el.focus()
}

export function focusSibling(el: HTMLElement, fallback?: HTMLElement | null) {
  const row = el.closest("li, label")
  const other = row?.nextElementSibling ?? row?.previousElementSibling
  ;(other?.querySelector<HTMLElement>("button, a") ?? fallback)?.focus()
}

function neighbour(row: Element | null, step: "nextElementSibling" | "previousElementSibling") {
  for (let other = row?.[step]; other; other = other[step]) {
    const action = other.querySelector<HTMLElement>("[data-row-action]")
    if (action) return action
  }
}

function handOver(el: HTMLElement | null, given?: HTMLElement | null) {
  if (!el) return
  const main = document.getElementById("main") ?? document.body
  const row = el.closest("li, tr, section")
  const heir =
    given ??
    neighbour(row, "nextElementSibling") ??
    neighbour(row, "previousElementSibling") ??
    row?.parentElement?.closest("section")?.querySelector<HTMLElement>("h2") ??
    main.querySelector<HTMLElement>("h1") ??
    main
  heirs.set(el, heir)
  if (document.activeElement === el) focusOrHeir(heir)
}

const OVERLAY = "[role=dialog],[role=alertdialog],[role=menu],[role=listbox]"
const REFUGE = "[tabindex],section,nav,[role=region]"

export function useFocusNet() {
  React.useEffect(() => {
    let last: HTMLElement | null = null
    let trail: HTMLElement[] = []
    let path = ""
    let timer = 0
    const lost = () => !!last && (!last.isConnected || last.matches(":disabled")) && document.activeElement === document.body
    const onFocusIn = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement) || e.target.closest(OVERLAY)) return
      last = e.target
      path = location.pathname
      trail = []
      for (let up = last.parentElement; up; up = up.parentElement) trail.push(up)
    }
    const onFocusOut = (e: FocusEvent) => {
      const el = e.target
      setTimeout(() => {
        if (el === last && document.activeElement === document.body && !lost()) last = null
      })
    }
    const rescue = () => {
      timer = 0
      if (path !== location.pathname) last = null
      if (!lost() || document.querySelector(OVERLAY)) return
      const refuge = trail.find((el) => el.isConnected && el.matches(REFUGE)) ?? document.getElementById("main")
      last = null
      if (!refuge) return
      if (refuge.tabIndex < 0) refuge.tabIndex = -1
      refuge.focus({ preventScroll: true })
    }
    const observer = new MutationObserver(() => {
      timer ||= window.setTimeout(rescue, 50)
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled"] })
    document.addEventListener("focusin", onFocusIn)
    document.addEventListener("focusout", onFocusOut)
    return () => {
      observer.disconnect()
      clearTimeout(timer)
      document.removeEventListener("focusin", onFocusIn)
      document.removeEventListener("focusout", onFocusOut)
    }
  }, [])
}

function assign<T>(ref: React.Ref<T> | undefined, value: T | null) {
  if (typeof ref === "function") return ref(value)
  if (ref) ref.current = value
}

export function useRowAction(ref?: React.Ref<HTMLButtonElement>, heirId?: string) {
  const own = React.useRef<HTMLButtonElement | null>(null)
  React.useLayoutEffect(() => {
    const el = own.current
    return () => handOver(el, heirId ? document.getElementById(heirId) : null)
  }, [heirId])
  return {
    "data-row-action": "",
    ref: (el: HTMLButtonElement | null) => {
      own.current = el
      return assign(ref, el)
    },
  }
}

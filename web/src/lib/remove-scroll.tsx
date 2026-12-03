import type { ComponentType, ReactNode } from "react"

// Stands in for the `react-remove-scroll` package (aliased in vite.config.ts), which injects a <style> element that the Console's CSP forbids.
// The page itself never scrolls (body is overflow: hidden), so there is nothing to lock.
export function RemoveScroll({ as: Slot, children }: { as: ComponentType<{ children: ReactNode }>; children: ReactNode }) {
  return <Slot>{children}</Slot>
}

import { create } from "zustand"

export type ToastKind = "success" | "error" | "message"
type Toast = { id: number; kind: ToastKind; text: string }

export const useToasts = create<{ toasts: Toast[] }>(() => ({ toasts: [] }))

let nextId = 0
const push = (kind: ToastKind) => (text: string) => {
  const id = ++nextId
  useToasts.setState((s) => ({ toasts: [...s.toasts, { id, kind, text }] }))
  return id
}

export const toast = { success: push("success"), error: push("error"), message: push("message") }
export const dismissToast = (id: number) => useToasts.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }))

import * as React from "react"

import { Button } from "@/components/ui/button"

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    if (!this.state.error) return this.props.children
    return (
      <main className="flex h-svh flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-xl font-semibold">Something went wrong</h1>
        <p className="max-w-md text-sm text-muted-foreground">The Console hit an unexpected error while showing this page. Reloading usually fixes it.</p>
        <pre className="max-w-xl overflow-x-auto rounded-lg bg-muted px-3 py-2 text-left font-mono text-xs">{this.state.error.message}</pre>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </main>
    )
  }
}

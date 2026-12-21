import * as React from "react"

import type { Result } from "@/lib/api"
import { useDb } from "@/lib/store"
import type { Snapshot } from "@/lib/types"

export function useDbUntilSent() {
  const live = useDb()
  const [held, hold] = React.useState<Snapshot | null>(null)
  const send = async <T>(request: Promise<Result<T>>) => {
    hold(live)
    const result = await request
    if (!result.ok) hold(null)
    return result
  }
  return [held ?? live, send] as const
}

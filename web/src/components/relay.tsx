import { RotateCwIcon } from "lucide-react"

import { RowButton, toastResult } from "@/components/shared"
import { useBusy } from "@/hooks/use-busy"
import { retryRelayCertificate } from "@/lib/actions"
import type { RelayCertificate } from "@/lib/types"

export function RetryCertificate({ certificate: { name, error, isOrdering }, heir }: { certificate: RelayCertificate; heir: string }) {
  const [busy, run] = useBusy()
  if (!error || isOrdering) return null
  return (
    <RowButton
      variant="outline"
      size="xs"
      heir={heir}
      aria-label={`Try to get the certificate for ${name} again now`}
      aria-busy={busy}
      onClick={() => void run(async () => void toastResult(await retryRelayCertificate(name), "hortus is trying again."))}
    >
      <RotateCwIcon /> Try again now
    </RowButton>
  )
}

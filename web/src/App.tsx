import * as React from "react"
import { Navigate, Route, Routes, useLocation } from "react-router"

import { AppShell } from "@/components/layout/app-shell"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { myWorkspaces } from "@/lib/perms"
import { retry, start, useDb, useMe, useStore } from "@/lib/store"
import { useThemeSync } from "@/lib/theme"
import { lastWorkspaceId } from "@/lib/ui"
import { EnrollPage, LoginPage } from "@/pages/auth"
import { FilesPage } from "@/pages/files"
import { InboxPage } from "@/pages/inbox"
import { InstructionsPage } from "@/pages/instructions"
import { NewSessionPage } from "@/pages/new-session"
import { ServicesPage } from "@/pages/services"
import { SettingsPage } from "@/pages/settings"
import { SshPage } from "@/pages/ssh"
import { WebAppsPage } from "@/pages/web"
import { WorkspacePage } from "@/pages/workspace"

const SessionPage = React.lazy(() => import("@/pages/session").then((m) => ({ default: m.SessionPage })))
const SchedulesPage = React.lazy(() => import("@/pages/schedules").then((m) => ({ default: m.SchedulesPage })))

function Lazy({ children }: { children: React.ReactNode }) {
  return (
    <React.Suspense
      fallback={
        <div className="flex flex-1 items-center justify-center">
          <Spinner className="size-5 text-muted-foreground" />
        </div>
      }
    >
      {children}
    </React.Suspense>
  )
}

function Home() {
  const db = useDb()
  const me = useMe()
  const mine = myWorkspaces(db, me)
  const last = lastWorkspaceId()
  const target = mine.find((w) => w.id === last) ?? mine[0]
  if (!target) return <Navigate to="/settings/workspaces" replace />
  return <Navigate to={`/w/${target.id}`} replace />
}

function RequireAuth({ children }: { children: React.ReactNode }) {
  const signedIn = useStore((s) => !!s.snapshot)
  const location = useLocation()
  if (!signedIn) return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />
  return <>{children}</>
}

export default function App() {
  const status = useStore((s) => s.status)
  React.useEffect(() => void start(), [])
  useThemeSync()
  if (status === "loading")
    return (
      <main className="flex h-svh items-center justify-center">
        <Spinner className="size-5 text-muted-foreground" />
      </main>
    )
  if (status === "unreachable")
    return (
      <main className="flex h-svh flex-col items-center justify-center gap-4 p-6 text-center">
        <h1 className="text-xl font-semibold">Can't reach the hortus server</h1>
        <p className="max-w-md text-sm text-muted-foreground">
          The Console could not load your data. Check your connection, or ask the operator whether the server is running.
        </p>
        <Button onClick={retry}>Try again</Button>
      </main>
    )
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/enroll" element={<EnrollPage />} />
      <Route
        element={
          <RequireAuth>
            <AppShell />
          </RequireAuth>
        }
      >
        <Route index element={<Home />} />
        <Route path="/inbox" element={<InboxPage view="updates" />} />
        <Route path="/inbox/requests" element={<InboxPage view="requests" />} />
        <Route path="/w/:wid" element={<WorkspacePage />} />
        <Route path="/w/:wid/new" element={<NewSessionPage />} />
        <Route
          path="/w/:wid/s/:sid"
          element={
            <Lazy>
              <SessionPage />
            </Lazy>
          }
        />
        <Route
          path="/w/:wid/schedules"
          element={
            <Lazy>
              <SchedulesPage />
            </Lazy>
          }
        />
        <Route path="/w/:wid/files/*" element={<FilesPage />} />
        <Route path="/w/:wid/instructions" element={<InstructionsPage />} />
        <Route path="/w/:wid/ssh" element={<SshPage />} />
        <Route path="/w/:wid/apps" element={<WebAppsPage />} />
        <Route path="/w/:wid/services" element={<ServicesPage />} />
        <Route path="/settings" element={<Navigate to="/settings/profile" replace />} />
        <Route path="/settings/workspace/:wid/:section" element={<SettingsPage group="workspace" />} />
        <Route path="/settings/admin/:section" element={<SettingsPage group="admin" />} />
        <Route path="/settings/:section" element={<SettingsPage group="account" />} />
        <Route path="*" element={<Home />} />
      </Route>
    </Routes>
  )
}

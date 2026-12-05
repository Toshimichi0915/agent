import type { ID, Snapshot, Workspace } from "./types"

export const defaultPreset = (db: Snapshot) => db.modelPresets.find((p) => p.id === db.defaultModelPreset)!

export const workspacePreset = (db: Snapshot, w: Pick<Workspace, "modelPresetId">) =>
  (w.modelPresetId && db.modelPresets.find((p) => p.id === w.modelPresetId)) || defaultPreset(db)

export const workspacesUsing = (db: Snapshot, presetId: ID) => db.workspaces.filter((w) => workspacePreset(db, w).id === presetId)

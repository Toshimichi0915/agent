import { accessSync, constants, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach } from "vitest"

import { createContext, type Ctx } from "../src/daemon/context.ts"
import { imageProblem } from "../src/daemon/vm/image.ts"
import { writeConfig } from "./helpers.ts"

export const PROJECT = resolve(import.meta.dirname, "..")
export const TMP = join(PROJECT, ".tmp", "temp-helpers")
export const IMAGE = join(PROJECT, ".tmp/vmhome/images/current")

const homes: string[] = []
const contexts: Ctx[] = []

afterEach(() => {
  for (const ctx of contexts.splice(0)) ctx.db.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

export function tempDir(prefix = "t-"): string {
  mkdirSync(TMP, { recursive: true })
  const dir = mkdtempSync(join(TMP, prefix))
  homes.push(dir)
  return dir
}

export function tempContext(): Ctx {
  const home = tempDir("home-")
  writeConfig(home, {})
  const ctx = createContext(home)
  contexts.push(ctx)
  return ctx
}

export function vmsUsable(): boolean {
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK)
  } catch {
    return false
  }
  return imageProblem(IMAGE) === null
}

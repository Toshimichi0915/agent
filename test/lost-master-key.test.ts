import { rmSync } from "node:fs"
import { expect, test } from "vitest"

import { createContext } from "../src/daemon/context.ts"
import { envCredential, world } from "./helpers.ts"

test("a home whose database holds sealed secrets but whose master.key is missing is refused instead of getting a fresh key", () => {
  const w = world()
  envCredential(w.ctx, w.alice, `user:${w.alice.id}`, "token")
  rmSync(w.ctx.paths.masterKey)
  let started: ReturnType<typeof createContext> | undefined
  try {
    expect(() => (started = createContext(w.ctx.paths.home))).toThrow(/master\.key/)
  } finally {
    started?.db.close()
  }
})

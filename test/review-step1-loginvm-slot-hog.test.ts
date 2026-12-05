import { expect, test } from "vitest"

import { startLoginVm } from "../src/daemon/core/loginvm.ts"
import { world } from "./helpers.ts"

const boot = () => ({ destroy: () => {} })

test("one member cannot hold every sign-in browser and lock everyone else out for 15 minutes", () => {
  const { ctx, alice, bob } = world()
  for (let i = 0; i < ctx.config.vm.max_login; i++) {
    startLoginVm(ctx, alice, { targetScope: `user:${alice.id}`, targetCredentialId: null, workspaceId: null }, boot)
  }

  expect(() => startLoginVm(ctx, bob, { targetScope: `user:${bob.id}`, targetCredentialId: null, workspaceId: null }, boot)).not.toThrow()
})

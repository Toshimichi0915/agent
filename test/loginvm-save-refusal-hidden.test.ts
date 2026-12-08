import { expect, test } from "vitest"

import { bootLoginVm, previewLoginVm, saveLoginVm, startLoginVm } from "../src/daemon/core/loginvm.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { world } from "./helpers.ts"
import { fakeLoginVms } from "./login-helpers.ts"

const TOO_MUCH = "This browser holds too much site data to save. Close it, open a new one and visit only the site you are signing in to."

test("the sign-in browser's own reason for refusing to save reaches the person saving", async () => {
  const { ctx, alice } = world()
  fakeLoginVms(ctx, () => {
    throw new Error(TOO_MUCH) // what src/exec/login.ts storage_state answers past 8 MB of site data
  })
  const target = { targetScope: `user:${alice.id}` as const, targetCredentialId: null, workspaceId: null }
  const vm = startLoginVm(ctx, alice, target, () => bootLoginVm(ctx, target))
  await vm.guest

  const save = saveLoginVm(ctx, alice, vm.id, { name: "x", description: "", targetDomains: ["example.com"], confidentiality: "PRIVATE", acl: [] })
  const error = (await save.catch((e: unknown) => e)) as ApiError
  // Today: 502 "The sign-in browser did not answer. Close it and start again." -- the person restarts,
  // visits the same sites and hits the same wall without ever learning why.
  expect(error.message).toContain("too much site data")

  const preview = (await previewLoginVm(ctx, alice, vm.id, ["example.com"]).catch((e: unknown) => e)) as ApiError
  expect(preview.message).toContain("too much site data")
  ctx.runtime.destroyLoginVms(() => true)
})

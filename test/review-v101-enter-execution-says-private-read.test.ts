import { expect, test } from "vitest"

import { engineWorld, say } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

test("after going back to Plan from Execution work with a credential, starting Execution without a plan is refused without claiming private content was read", async () => {
  const w = engineWorld([say("Ready.")])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [credential] })
  await w.api.json("POST", `/api/sessions/${id}/rollback`)
  expect((await w.detail(id)).accesses.map((a) => a.ref)).toEqual(["privileged"])

  const refused = await w.api
    .json("POST", `/api/sessions/${id}/enter-execution`, {})
    .catch((error: { status: number; body: { message?: string; error?: { message?: string } } }) => error)
  expect(refused).toMatchObject({ status: 409 })
  expect(JSON.stringify((refused as { body: unknown }).body)).not.toMatch(/read private/)
})

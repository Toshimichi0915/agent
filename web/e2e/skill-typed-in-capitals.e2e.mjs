import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "skill-typed-in-capitals",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const root = join(
      t.db((db) => db.prepare("SELECT fs_path FROM workspaces WHERE id = ?").get(wid).fs_path),
      "workspace",
    )
    const file = join(root, ".agents/skills/review/SKILL.md")
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "---\ndescription: Review a change\n---\nReview $ARGUMENTS.")

    await A.goto(`${t.BASE}/w/${wid}/new`)
    const box = A.getByLabel("Message to hortus")
    await box.pressSequentially("/Review")
    await A.getByRole("option", { name: /\/review/ }).waitFor()
    await box.press("Enter")
    const value = await box.inputValue()
    assert(value === "/review ", `Enter should complete /Review to the skill's name, got ${JSON.stringify(value)}`)
    await box.press("Enter")
    await A.waitForURL(/\/s\//)
    const sid = A.url().split("/s/")[1].split(/[?#/]/)[0]
    const kinds = (await t.api(A, "GET", `/api/sessions/${sid}?after=0`)).body.events.map((e) => e.kind)
    assert(kinds.includes("skill_invocation"), `sending /review should start it, got: ${kinds.join(", ")}`)
  },
  { model: true },
)

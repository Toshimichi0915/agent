import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "skills",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const root = join(
      t.db((db) => db.prepare("SELECT fs_path FROM workspaces WHERE id = ?").get(wid).fs_path),
      "workspace",
    )
    const files = {
      "AGENTS.md": "Use pnpm.",
      "api/AGENTS.md": "API rules.",
      "api/src/AGENTS.md": "Source rules.",
      ".agents/skills/review/SKILL.md": "---\ndescription: Review a change carefully\nargument-hint: [file]\n---\nReview $ARGUMENTS line by line.",
      ".agents/skills/broken/SKILL.md": "---\nname: [oops\n---\nbody",
    }
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), content)
    }

    await A.goto(`${t.BASE}/settings/instructions`)
    await A.getByLabel("Personal instructions").fill("Answer briefly.")
    await A.getByRole("button", { name: "Save instructions" }).click()
    await A.getByText("Personal instructions saved").first().waitFor()
    await A.getByRole("button", { name: "Import SKILL.md" }).first().click()
    await A.getByLabel("SKILL.md contents").fill("---\nname: tdd\ndescription: Test first\n---\nWrite a failing test for $1, then fix it.")
    await A.getByRole("button", { name: "Fill in the form" }).click()
    assert((await A.getByLabel("Name", { exact: true }).inputValue()) === "tdd", "importing a SKILL.md should fill in its name")
    await A.getByRole("button", { name: "Create skill" }).click()
    await A.getByText("/tdd created").first().waitFor()
    await A.getByRole("button", { name: "Actions for /tdd" }).waitFor()

    await A.goto(`${t.BASE}/w/${wid}/instructions`)
    await A.getByText("/review", { exact: true }).waitFor()
    await A.getByText("/tdd", { exact: true }).waitFor()
    await A.getByRole("button", { name: "Preview /review" }).click()
    await A.getByText("Review $ARGUMENTS line by line.").first().waitFor()
    await A.keyboard.press("Escape")
    await A.getByRole("tab", { name: /Problems/ }).click()
    await A.getByText("/workspace/.agents/skills/broken/SKILL.md").waitFor()
    await A.getByRole("tab", { name: /Instructions/ }).click()
    await A.getByText("/workspace/AGENTS.md").waitFor()
    await A.getByText("/workspace/api/AGENTS.md").waitFor()

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByRole("button", { name: "Working folder: /workspace" }).click()
    await A.getByRole("option", { name: /^api/ }).click()
    await A.getByRole("button", { name: "Working folder: /workspace/api" }).waitFor()

    const box = A.getByLabel("Message to hortus")
    await box.fill("/rev")
    await A.getByRole("option", { name: /\/review/ }).waitFor()
    await box.press("Enter")
    assert((await box.inputValue()) === "/review ", `choosing a skill should insert its name, got ${JSON.stringify(await box.inputValue())}`)
    await box.pressSequentially("src/a.ts")
    await A.getByRole("button", { name: "Starts /review. Preview it" }).waitFor()

    await box.fill("/broken now")
    await A.getByText(/The skill \/broken can't be used/)
      .first()
      .waitFor()
    await box.fill("/nothing here")
    await A.getByText("so it's sent as plain text", { exact: false }).first().waitFor()

    await box.fill("/review src/a.ts")
    await box.press("Enter")
    await A.waitForURL(/\/s\//)
    await A.getByRole("button", { name: /Started skill \/review/ }).click()
    await A.getByText("Review src/a.ts line by line.").waitFor()
    await A.getByText("Working folder:", { exact: false }).first().waitFor()
  },
  { model: true },
)

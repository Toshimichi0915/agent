import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("v102-keyfocus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  for (const name of ["laptop", "desktop"]) {
    const keyFile = `${t.HOME}/id_${name}`
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", name, "-f", keyFile])
    await t.api(A, "POST", "/api/me/ssh-keys", { name, publicKey: readFileSync(`${keyFile}.pub`, "utf8") })
  }
  await A.goto(`${t.BASE}/settings/ssh-keys`)
  await A.getByRole("button", { name: "Delete laptop" }).press("Enter")
  const confirmDialog = A.getByRole("alertdialog")
  await confirmDialog.getByRole("button", { name: "Delete key" }).press("Enter")
  await confirmDialog.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: "Delete laptop" }).waitFor({ state: "detached" })
  await A.waitForTimeout(500)
  const focused = await A.evaluate(() =>
    document.activeElement === document.body ? "the page body" : (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName),
  )
  assert(
    focused !== "the page body",
    `after deleting an SSH key with the keyboard, focus should move to the next key's delete button (as revoking an invite does), but it is on ${focused}`,
  )
})

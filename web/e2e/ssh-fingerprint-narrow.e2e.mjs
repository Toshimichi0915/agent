import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("v102-fpnarrow", async (t) => {
  const A = await t.page("light", { width: 380, height: 800 })
  await t.login(A, "admin", ADMIN_PW)
  const keyFile = `${t.HOME}/id_ed25519`
  spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "laptop", "-f", keyFile])
  await t.api(A, "POST", "/api/me/ssh-keys", { name: "laptop", publicKey: readFileSync(`${keyFile}.pub`, "utf8") })
  const fingerprint = spawnSync("ssh-keygen", ["-lf", `${keyFile}.pub`], { encoding: "utf8" }).stdout.split(" ")[1]
  await A.goto(`${t.BASE}/settings/ssh-keys`)
  const shown = A.getByText(fingerprint, { exact: true })
  await shown.waitFor()
  const cut = await shown.evaluate((el) => el.scrollWidth > el.clientWidth)
  assert(!cut, "at 380 px the whole SSH key fingerprint should be readable, so people can compare it with ssh-keygen -lf, but it is cut off with an ellipsis")
})

import { spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "ssh",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "SSH e2e", ownerKind: "user", ownerId: me.id })).body.id
    const keyFile = `${t.HOME}/id_ed25519`
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "admin@laptop", "-f", keyFile])
    const publicKey = readFileSync(`${keyFile}.pub`, "utf8")
    const fingerprint = spawnSync("ssh-keygen", ["-lf", `${keyFile}.pub`], { encoding: "utf8" }).stdout.split(" ")[1]
    const toast = (text) => A.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
    const dialog = A.getByRole("dialog")
    const confirmDialog = A.getByRole("alertdialog")

    await A.goto(`${t.BASE}/w/${wid}`)
    await A.getByRole("link", { name: "SSH & SFTP" }).click()
    await A.getByRole("heading", { name: "SSH & SFTP", level: 1 }).waitFor()
    await A.getByText("Add an SSH key to connect").waitFor()
    const command = `ssh -p ${t.SSH_PORT} ${wid}@localhost`
    await A.getByText(command, { exact: true }).waitFor()
    const hostKey = (await t.api(A, "GET", "/api/snapshot")).body.ssh.hostKeyFingerprint
    await A.getByText(hostKey).waitFor()
    await A.getByText(/not using a post-quantum key exchange algorithm/).waitFor()

    await A.getByRole("link", { name: "Add SSH key" }).click()
    await A.getByRole("heading", { name: "SSH keys", level: 1 }).waitFor()
    await A.getByRole("button", { name: "Add SSH key" }).click()
    await dialog.getByLabel("Public key").fill(readFileSync(keyFile, "utf8"))
    await dialog.getByRole("button", { name: "Add key" }).click()
    await dialog.getByRole("alert").filter({ hasText: "That is a private key" }).waitFor()
    await dialog.getByLabel("Public key").fill(publicKey)
    await dialog.getByRole("button", { name: "Add key" }).click()
    await toast("SSH key added")
    await dialog.waitFor({ state: "hidden" })
    await A.getByRole("listitem").filter({ hasText: "admin@laptop" }).getByText(fingerprint, { exact: true }).waitFor()
    await A.waitForFunction(() => document.activeElement?.textContent?.includes("Add SSH key"), null, { timeout: 5000 })

    t.db((db) => db.prepare("UPDATE console_sessions SET created = ?").run(new Date(Date.now() - 11 * 60_000).toISOString()))
    await A.reload()
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "admin@desktop", "-f", `${keyFile}_2`])
    await A.getByRole("button", { name: "Add SSH key" }).click()
    await dialog.getByLabel("Public key").fill(readFileSync(`${keyFile}_2.pub`, "utf8"))
    await dialog.getByRole("button", { name: "Add key" }).click()
    await dialog.getByRole("heading", { name: "Sign in again to add a key" }).waitFor()
    await A.waitForFunction(() => document.activeElement?.textContent?.includes("Sign out and sign in again"), null, { timeout: 5000 })
    await dialog.getByRole("button", { name: "Sign out and sign in again" }).click()
    await A.waitForURL((u) => u.pathname === "/login")
    await A.getByLabel("Username").fill("admin")
    await A.getByLabel("Password").fill(ADMIN_PW)
    await A.getByRole("button", { name: "Sign in", exact: true }).click()
    await A.waitForURL((u) => u.pathname === "/settings/ssh-keys")
    await A.getByRole("button", { name: "Add SSH key" }).click()
    await dialog.getByLabel("Public key").waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()

    await A.goto(`${t.BASE}/w/${wid}/ssh`)
    await A.getByText("You're not connected, and you have no SSH sandbox running.").waitFor()
    const ssh = spawn(
      "ssh",
      [
        "-p",
        String(t.SSH_PORT),
        "-i",
        keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        `${wid}@127.0.0.1`,
        "echo connected; sleep 600",
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    )
    let out = ""
    let err = ""
    ssh.stdout.on("data", (d) => (out += d))
    ssh.stderr.on("data", (d) => (err += d))
    const exited = new Promise((resolve) => ssh.once("exit", resolve))
    for (let i = 0; i < 300 && !out.includes("connected"); i++) await A.waitForTimeout(100)
    assert(out.includes("connected"), `ssh should run a command in the sandbox: ${out}${err}`)
    await A.getByRole("status").filter({ hasText: "You have 1 SSH connection open." }).waitFor({ state: "attached" })
    await A.getByText("1 connection open").waitFor()

    await A.getByRole("button", { name: "Disconnect your SSH sandbox" }).click()
    await confirmDialog.getByRole("button", { name: "Disconnect" }).click()
    await toast("Disconnected")
    await exited
    assert(err.includes("Your SSH sandbox was stopped from the Console."), `ssh should say why it was closed: ${err}`)
    await A.getByText("You're not connected, and you have no SSH sandbox running.").waitFor()

    const narrow = await t.page("dark", { width: 380, height: 800 })
    await t.login(narrow, "admin", ADMIN_PW)
    await narrow.goto(`${t.BASE}/w/${wid}/ssh`)
    await narrow.getByRole("heading", { name: "SSH & SFTP", level: 1 }).waitFor()
    for (const tab of ["Terminal", "Code editor", "File transfer"]) {
      await narrow.getByRole("tab", { name: tab }).click()
      const overflow = await narrow.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
      assert(overflow <= 0, `the ${tab} tab should fit 380 px, overflow ${overflow}`)
    }
    await narrow.context().close()

    await A.goto(`${t.BASE}/settings/workspace/${wid}/ssh`)
    await A.getByRole("heading", { name: "SSH access", level: 1 }).waitFor()
    await A.getByRole("switch", { name: "Allow SSH & SFTP" }).click()
    await confirmDialog.getByRole("button", { name: "Turn off SSH" }).click()
    await toast("SSH turned off")
    await A.goto(`${t.BASE}/w/${wid}/ssh`)
    await A.getByText("SSH is turned off for this workspace").waitFor()
    const refused = spawnSync(
      "ssh",
      [
        "-p",
        String(t.SSH_PORT),
        "-i",
        keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        `${wid}@127.0.0.1`,
        "true",
      ],
      { encoding: "utf8", timeout: 20_000 },
    )
    assert(refused.stderr.includes("SSH is turned off for this workspace."), `ssh should explain the refusal: ${refused.stderr}`)

    await A.goto(`${t.BASE}/w/${wid}/files`)
    await A.getByRole("region", { name: "Disk usage" }).getByText("SSH home folders").waitFor()
  },
  { vm: true },
)

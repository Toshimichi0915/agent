import { spawn, spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"

import { addApp, hostApps } from "./fake-internet.mjs"
import { ADMIN_PW, assert, hortus, ROOT, run } from "./lib.mjs"

const DASH = "https://dash.demo.apps.test"

await run(
  "relay-connection",
  async (t) => {
    const { relay, proxyUrl, acmeCa, consoleHost } = t.internet
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const wid = await hostApps(t, A, "Reports", [{ name: "dash", port: 3000 }])
    const keyFile = `${t.HOME}/id_ed25519`
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", keyFile])
    const added = await t.api(A, "POST", "/api/me/ssh-keys", { name: "laptop", publicKey: readFileSync(`${keyFile}.pub`, "utf8") })
    assert(added.status === 200, `the key should be added: ${JSON.stringify(added)}`)

    const proxyCommand = `env HTTPS_PROXY=${proxyUrl} node ${ROOT}/src/cli/main.ts relay ssh %h --ca ${acmeCa}`
    const options = { ProxyCommand: proxyCommand, IdentitiesOnly: "yes", BatchMode: "yes", StrictHostKeyChecking: "no", UserKnownHostsFile: "/dev/null" }
    const ssh = spawn("ssh", ["-i", keyFile, ...Object.entries(options).flatMap(([name, value]) => ["-o", `${name}=${value}`]), `${wid}@${consoleHost}`, "cat"])
    let said = ""
    ssh.stdout.on("data", (data) => (said += data))
    ssh.stderr.on("data", (data) => (said += data))
    const sshEnded = new Promise((resolve) => ssh.once("close", resolve))
    const echoes = async (text) => {
      ssh.stdin.write(`${text}\n`)
      for (let i = 0; i < 600 && !said.includes(text); i++) await A.waitForTimeout(100)
      assert(said.includes(text), `SSH should answer through the relay: ${said}`)
    }
    await echoes("before the handover")

    const W = await A.context().newPage()
    await W.goto(DASH)
    await W.getByRole("heading", { name: "Hello from dash" }).waitFor()
    await W.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<a href="/export">Export</a>'))
    const started = W.waitForEvent("download")
    await W.getByRole("link", { name: "Export" }).click()
    const download = await started

    const before = relay.active
    before.drain()
    while (relay.active === before) await A.waitForTimeout(50)
    const B = await t.page()
    await t.login(B, "admin", ADMIN_PW)
    await (await B.context().newPage()).goto(`${DASH}/finish`)
    assert(
      [...relay.active.streams.values()].some(({ prelude }) => prelude.name === "dash.demo.apps.test"),
      "new visits should use the new connection",
    )
    const saved = readFileSync(await download.path(), "utf8")
    assert(saved === "a".repeat(1_000_000) + "b".repeat(1_000_000), `the download should be whole, not ${saved.length} characters`)
    await echoes("after the handover")
    assert(before.step === "open", "the old connection should stay open while it is in use")

    const banner = A.getByRole("status").filter({ hasText: "Reconnecting" })
    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\nConnection: close\r\n\r\n"
    for (const { socket } of relay.connections) socket.terminate()
    await banner.waitFor({ timeout: 15_000 })
    await sshEnded
    assert(/closed by remote host|was lost/.test(said), `SSH should say that the connection ended: ${said}`)
    relay.onUpgrade = null
    await banner.waitFor({ state: "hidden", timeout: 30_000 })
    await addApp(t, B, wid, { name: "late", port: 3001, enabled: false })
    await A.getByRole("button", { name: "Actions for late" }).waitFor()

    const main = A.locator("#main")
    const alert = A.getByRole("alertdialog")
    const toggle = (name) => main.getByRole("switch", { name, exact: true })
    const connected = () => main.getByRole("status").getByText("Connected (WebSocket)", { exact: true }).waitFor()
    await A.goto(`${t.BASE}/settings/admin/relay`)
    await connected()
    for (const [name, confirm] of [
      ["SSH over port 443", "Turn off"],
      ["Public edge caching & custom domains", "Turn off public edge"],
    ]) {
      await toggle(name).click()
      await alert.getByRole("button", { name: confirm }).click()
      await alert.waitFor({ state: "hidden" })
      await A.reload()
      await connected()
      assert(!(await toggle(name).isChecked()), `the Console should still work through the relay and show that this is off: ${name}`)
    }

    await toggle("Enable Relay connection").click()
    await alert.getByText("You are using the Console through the Relay right now.", { exact: false }).waitFor()
    await alert.getByRole("button", { name: "Turn off Relay" }).click()
    await main.getByRole("alert").getByText("The Relay is off, so this page no longer works").waitFor()
    await banner.waitFor()
    assert(relay.deletions === 1, "the relay should have been told to delete the addresses")
    const refused = await B.goto(t.BASE).catch((error) => error.message)
    assert(String(refused).includes("ERR_SSL_UNRECOGNIZED_NAME_ALERT"), `the relay shouldn't know the Console any more: ${refused}`)

    await hortus(t.HOME, ["relay", "on"])
    await banner.waitFor({ state: "hidden", timeout: 30_000 })
    await connected()
    assert((await main.getByRole("alert").count()) === 0, "the page should work again without a warning")
    await B.goto(`${DASH}/`)
    await B.getByRole("heading", { name: "Hello from dash" }).waitFor()
  },
  { relay: true, vm: true },
)

import { createHash } from "node:crypto"
import { once } from "node:events"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { connect } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { connect as connectTls } from "node:tls"

import { startFakeAcme } from "../../test/fake-acme.ts"
import { createFakeCa } from "../../test/fake-ca.ts"
import { startFakeRelay } from "../../test/fake-relay.ts"
import { startFakeVisitorPort } from "../../test/fake-visitor-port.ts"

export const RELAY_TOKEN = "hrp-example-token-000102030405060708090a0b0c0d0e0f"
export const CONSOLE_HOST = "demo.hortus.test"
export const APPS_DOMAIN = "demo.apps.test"
export const EDGE_TARGETS = {
  cname_target: "edge.relay.test",
  ipv4: ["93.184.216.34"],
  ipv6: ["2606:2800:220:1::1"],
  acme_account_uri: "https://ca.test/account/1",
  caa_identities: ["ca.test"],
}

export async function startFakeInternet(HOME) {
  const ca = await createFakeCa("Fake Relay CA")
  const relay = await startFakeRelay(ca)
  const visitors = await startFakeVisitorPort(relay, ca)
  const visit = () => connect(visitors.port, "127.0.0.1")
  const acme = await startFakeAcme({ txt: (name) => relay.txt(name), open: visit })
  const proxy = createServer().on("connect", (_request, socket) => {
    const visitor = visit()
    visitor.on("error", () => socket.destroy()).on("close", () => socket.destroy())
    socket.on("error", () => visitor.destroy()).on("close", () => visitor.destroy())
    socket.write("HTTP/1.1 200 OK\r\n\r\n")
    socket.pipe(visitor).pipe(socket)
  })
  await once(proxy.listen(0, "127.0.0.1"), "listening")

  relay.tokens = [RELAY_TOKEN]
  relay.enrollment = { instance_id: "demo", console_host: CONSOLE_HOST, web_base_domain: APPS_DOMAIN }
  relay.policy.edge_dns_targets = EDGE_TARGETS
  const relayCa = `${HOME}/relay-ca.pem`
  const acmeCa = `${HOME}/acme-ca.pem`
  writeFileSync(relayCa, relay.ca)
  writeFileSync(acmeCa, acme.root.cert)

  const trusted = [ca, ...acme.issuers].map(({ certificate }) => createHash("sha256").update(Buffer.from(certificate.publicKey.rawData)).digest("base64"))
  const reaches = (servername) =>
    new Promise((resolve) => {
      const socket = connectTls({ socket: visit(), servername, ca: acme.root.cert }, () => resolve(true))
      socket.on("error", () => resolve(false)).on("secureConnect", () => socket.destroy())
    })
  return {
    relay,
    visitors,
    acme,
    acmeCa,
    consoleHost: CONSOLE_HOST,
    browserArgs: [`--host-resolver-rules=MAP *:443 127.0.0.1:${visitors.port}`, `--ignore-certificate-errors-spki-list=${trusted.join(",")}`],
    config: { relay: { acme: { directory_url: acme.directoryUrl, ca_bundle: acmeCa } } },
    enroll: ["relay", "enroll", "--endpoint", relay.endpoint, "--ca", relayCa, "--token"],
    answers: `${RELAY_TOKEN}\ny\ny\n`,
    proxyUrl: `http://127.0.0.1:${proxy.address().port}`,
    async untilReachable(name) {
      for (const start = Date.now(); !(await reaches(name)); await sleep(100)) {
        if (Date.now() - start > 15_000) throw new Error(`${name} can't be reached through the relay: ${JSON.stringify(acme.orders)}`)
      }
    },
    violations: () => [...relay.violations, ...acme.violations],
    async stop() {
      visitors.stop()
      proxy.close()
      await Promise.allSettled([relay.stop(), acme.stop()])
    },
  }
}

export async function addApp(t, page, workspaceId, { name, port, visibility = "private", enabled = true }) {
  const body = { name, subdomain: name, port, visibility, command: `NAME=${name} exec node server.js`, cwd: "app", credentialIds: [], enabled }
  const added = await t.api(page, "POST", `/api/workspaces/${workspaceId}/web-sites`, body)
  if (added.status !== 200) throw new Error(`${name} wasn't added: ${JSON.stringify(added)}`)
}

export async function hostApps(t, page, workspace, apps) {
  const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
  const { id } = (await t.api(page, "POST", "/api/workspaces", { name: workspace, ownerKind: "user", ownerId })).body
  const folder = `${t.db((db) => db.prepare("SELECT fs_path FROM workspaces WHERE id = ?").get(id)).fs_path}/workspace/app`
  mkdirSync(folder, { recursive: true })
  cpSync(`${import.meta.dirname}/relay-app.js`, `${folder}/server.js`)
  for (const app of apps) await addApp(t, page, id, app)
  await page.goto(`${t.BASE}/w/${id}/apps`)
  const running = page.getByText("Running", { exact: true })
  await running.nth(apps.length - 1).waitFor({ timeout: 90_000 })
  return id
}

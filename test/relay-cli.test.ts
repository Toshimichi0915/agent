import { readFileSync, writeFileSync } from "node:fs"
import { request } from "node:http"
import { text } from "node:stream/consumers"
import { describe, expect, test, vi } from "vitest"

import { editConfig, type ConfigChange } from "../src/daemon/config.ts"
import type { Ctx } from "../src/daemon/context.ts"
import { refreshHardBlocked } from "../src/daemon/core/egress.ts"
import { version } from "../src/daemon/relay/connection.ts"
import { enrollWithToken } from "../src/daemon/relay/enroll.ts"
import { keyFingerprint, tokenId } from "../src/daemon/relay/identity.ts"
import { acceptAcmeTerms, acmeAccount, activeEnrollment, beginEnrollment, pendingEnrollment, savePolicy, storedPolicy } from "../src/daemon/relay/store.ts"
import { BEHIND_RELAY, hortus, RELAY_TOKEN, serverWithRelay, startHortus } from "./cli-helpers.ts"
import { testContext } from "./helpers.ts"
import { until } from "./relay-helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))
vi.mock("../src/daemon/core/egress.ts", async (importActual) => {
  const actual = await importActual<typeof import("../src/daemon/core/egress.ts")>()
  return { ...actual, refreshHardBlocked: vi.fn(actual.refreshHardBlocked) }
})

const TOKEN = RELAY_TOKEN
const DIRECTORY = "https://localhost:1/directory"

async function server(change?: ConfigChange) {
  const world = await serverWithRelay(change)
  const saved = () => JSON.parse(readFileSync(world.ctx.paths.config, "utf8"))
  return { ...world, saved }
}

const unchanged = ({ ctx, saved }: { ctx: Ctx; saved: () => unknown }) => {
  const before = { file: saved(), running: structuredClone(ctx.config), enrollment: activeEnrollment(ctx) }
  return () => {
    expect({ file: saved(), running: ctx.config, enrollment: activeEnrollment(ctx) }).toEqual(before)
    expect(acmeAccount(ctx)).toBeUndefined()
  }
}

describe("enrolling with a token", () => {
  test("new names are saved after a yes, and the running server keeps its old ones until it is restarted", async () => {
    const { ctx, relay, client, bundle, saved, withToken, run } = await server()
    const { code, stdout, stderr } = await withToken("y\ny\n", ["--name", "garden"])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    expect(stdout).toMatch(/console\.base_url +http:\/\/localhost:7443 +-> +https:\/\/garden\.hortus\.me\n/)
    expect(stdout).toMatch(/web\.base_domain +not set +-> +garden\.hortus\.app\n/)
    expect(stdout).toContain("The Console then no longer works at http://localhost:7443. Passkeys belong to that address")
    expect(stdout).toContain("Restart hortusd to start using the relay. The Console is then at https://garden.hortus.me.")
    expect(stdout).not.toContain(TOKEN)
    expect(saved()).toMatchObject({
      console: { base_url: "https://garden.hortus.me" },
      web: { base_domain: "garden.hortus.app" },
      relay: { enabled: true, endpoint: relay.endpoint, ca_bundle: bundle, spki_pin: null },
    })
    expect(ctx.config).toMatchObject({ console: { base_url: "http://localhost:7443" }, web: { base_domain: null }, relay: { enabled: false } })
    expect(activeEnrollment(ctx)).toMatchObject({
      instance_id: "garden",
      console_host: "garden.hortus.me",
      status: "enrolled",
      public_key: relay.instances[0]!.publicKey,
    })
    expect(acmeAccount(ctx)).toMatchObject({ terms_accepted: expect.any(String) })
    expect(client.current).toBeNull()
    expect((await run(["status"])).stdout).toMatch(/State +off\n[^]*Restart hortusd to apply them\./)
  })

  test("a server that already has the relay's names starts using it at once, without being asked about them", async () => {
    const { ctx, relay, client, withToken, run } = await server(BEHIND_RELAY)
    const { code, stdout } = await withToken("y\n")
    expect(code).toBe(0)
    expect(stdout).not.toContain("Change them?")
    expect(stdout).toContain(`Connected to ${relay.endpoint}. The Console is at https://demo.hortus.me`)
    expect(client.current).not.toBeNull()
    expect(ctx.config.relay.enabled).toBe(true)
    expect(refreshHardBlocked).toHaveBeenCalledWith(ctx)
    const status = await run(["status"])
    expect(status.stdout).toMatch(/State +connected since \d{4}-\d\d-\d\d \d\d:\d\d UTC\n/)
    expect(status.stdout).toMatch(/Console +https:\/\/demo\.hortus\.me, no certificate yet\n/)
    expect(status.stdout).toMatch(/SSH +through the relay: ssh -o ProxyCommand="hortus relay ssh %h" <workspace ID>@demo\.hortus\.me\n/)
  })

  test("the status says when hortus tries again after an order of a certificate was interrupted", async () => {
    const { ctx, withToken, run } = await server(BEHIND_RELAY)
    expect((await withToken("y\n")).code).toBe(0)
    const inTenMinutes = new Date(Date.now() + 600_000).toISOString()
    await until(() => !!ctx.db.get("SELECT 1 FROM relay_acme_orders WHERE name = 'demo.hortus.me' AND error IS NOT NULL"))
    ctx.db.run("UPDATE relay_acme_orders SET error = NULL, retry_at = ?", inTenMinutes)
    const { stdout } = await run(["status"])
    expect(stdout).toMatch(/Console +https:\/\/demo\.hortus\.me, no certificate yet\n/)
    const at = `${inTenMinutes.slice(0, 16).replace("T", " ")} UTC`
    expect(stdout).toContain(`\nhortus was interrupted while it was getting a certificate for demo.hortus.me. The next attempt is at ${at}.\n`)
    expect(stdout).not.toContain("couldn't get a certificate")
    ctx.db.run("UPDATE relay_acme_orders SET retry_at = ?", new Date().toISOString())
    expect((await run(["status"])).stdout).not.toContain("interrupted")
  })

  test("the status shows no SSH command while the relay refuses SSH, and no shared certificate if the relay doesn't support one", async () => {
    const { relay, withToken, run } = await server(BEHIND_RELAY)
    relay.capabilities = ["tls_alpn01"]
    const answer = relay.onRoutes
    relay.onRoutes = (connection, routes) => {
      const control = connection.control.bind(connection)
      connection.control = (type, body) => control(type, type === "SYNC_ROUTES_ACK" ? { ...body, ssh_accepted: false } : body)
      answer(connection, routes)
    }
    expect((await withToken("y\n")).code).toBe(0)
    const { stdout } = await run(["status"])
    expect(stdout).toMatch(/State +connected since/)
    expect(stdout).toMatch(/SSH +not through the relay\n/)
    expect(stdout).toMatch(/Web apps +https:\/\/<name>\.demo\.hortus\.app\n/)
  })

  test.each([
    ["no to the new names", "n\n", "Nothing was changed"],
    ["nothing at all", "", "No answer was given"],
    ["no to the certificate authority's terms", "y\nn\n", "Nothing was changed"],
  ])("answering %s changes nothing, and the same command goes on later with the same key", async (_what, answers, message) => {
    const world = await server()
    const isUnchanged = unchanged(world)
    const { code, stderr } = await world.withToken(answers)
    expect(code).toBe(1)
    expect(stderr).toContain(message)
    expect(stderr).toContain("run the same command again within 10 minutes")
    isUnchanged()
    expect((await world.withToken()).code).toBe(0)
    expect(world.relay.instances.map(({ publicKey }) => publicKey)).toEqual([activeEnrollment(world.ctx)!.public_key])
  })

  test("a refused token or an answer that fails a check changes nothing", async () => {
    const world = await server()
    const isUnchanged = unchanged(world)
    expect(await world.run(["enroll", ...world.at, "--token", "wrong"])).toMatchObject({ code: 1, stderr: expect.stringContaining("didn't accept the token") })
    world.relay.onEnroll = () => ({ status: 200, body: { instance_id: "demo", console_host: "demo.hortus.me" } })
    expect(await world.withToken()).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("doesn't prove that it knows the token") })
    isUnchanged()
  })

  test("a key that the relay already knows is replaced by a new one", async () => {
    const world = await server()
    const known = beginEnrollment(world.ctx, world.relay.endpoint, tokenId(TOKEN))
    world.relay.instances = [{ id: "old", publicKey: known, consoleHost: "old.hortus.me", webBaseDomain: null }]
    expect((await world.withToken()).code).toBe(0)
    expect(activeEnrollment(world.ctx)!.public_key).not.toBe(known)
  })

  test("the relay's policy is kept as far as it is valid", async () => {
    const { ctx, relay, withToken } = await server()
    relay.enrollment = { plan: "free", max_web_sites: "three", upgrade_url: "https://hortus.test/plans" }
    expect((await withToken()).code).toBe(0)
    expect(storedPolicy(ctx)).toMatchObject({ plan: "free", upgrade_url: "https://hortus.test/plans" })
    expect(storedPolicy(ctx)).not.toHaveProperty("max_web_sites")
  })

  test.each([
    [["--endpoint", "https://relay.test/x"], "The address must be the relay's host name"],
    [["--endpoint", "localhost:1", "--spki-pin", "abc"], "--spki-pin must be the SHA-256"],
    [["--endpoint", "localhost:1", "--ca", "/nowhere.pem"], "/nowhere.pem can't be used"],
    [["--endpoint", "localhost:1"], "localhost:1 can't be reached"],
    [["--endpoint", "localhost:1", "--instance-id", "demo"], "Give either --token or --instance-id"],
  ])("%j is refused", async (options, message) => {
    const world = await server()
    const isUnchanged = unchanged(world)
    expect(await world.run(["enroll", "--token", TOKEN, ...options])).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining(message) })
    isUnchanged()
  })

  test("the relay of hortusd.json is used when no other is named, with its certificate authority and pin", async () => {
    const { ctx, relay, bundle, run, saved } = await server()
    editConfig(ctx, (config) => void Object.assign(config.relay, { endpoint: relay.endpoint, ca_bundle: bundle, spki_pin: relay.pin }))
    expect((await run(["enroll", "--token"], `${TOKEN}\ny\ny\n`)).stdout).toContain(`Relay: ${relay.endpoint} (from relay.endpoint`)
    expect(saved().relay).toMatchObject({ enabled: true, ca_bundle: bundle, spki_pin: relay.pin })
  })

  test("without a running hortusd nothing is asked", async () => {
    const { paths } = testContext()
    const { code, stdout, stderr } = await hortus(["relay", "enroll", "--token"], { HORTUS_HOME: paths.home })
    expect({ code, stdout, stderr }).toEqual({ code: 1, stdout: "", stderr: "hortus: hortusd is not running. Start it with `hortusd` first.\n" })
  })
})

describe("enrolling again", () => {
  test("an enrolled server is refused until relay use is off and the relay has deleted it", async () => {
    const world = await server(BEHIND_RELAY)
    const { ctx, relay, client, run, withToken } = world
    await withToken()
    const first = activeEnrollment(ctx)!.public_key
    expect((await withToken()).stderr).toContain(`already enrolled with ${relay.endpoint} as "demo". To enroll it again, run \`hortus relay off\` first.`)
    expect((await run(["login"])).stderr).toContain("already enrolled")

    const answers = relay.onConnect
    relay.onConnect = (peer) => void peer.socket.terminate()
    relay.active!.socket.terminate()
    await until(() => !client.current)
    expect((await run(["off"])).stdout).toMatch(/Relay use is off, but \S+ hasn't confirmed yet that it deleted [^]*hortus keeps trying for 7 days/)
    expect((await withToken()).stderr).toContain("hasn't confirmed yet that it deleted this server's former enrollment")
    expect((await run(["status"])).stdout).toMatch(/State +off since .* hasn't confirmed yet/)

    relay.onConnect = answers
    relay.tokens.push("second-token")
    relay.enrollment = { console_host: "demo.hortus.me", web_base_domain: "demo.hortus.app" }
    const again = await run(["enroll", ...world.at, "--token", "--replace"], "second-token\n")
    expect(again).toMatchObject({ code: 0, stdout: expect.stringContaining("Connected to") })
    expect(activeEnrollment(ctx)!.public_key).not.toBe(first)
  })

  test("--replace moves the open connection over to the new enrollment", async () => {
    const { ctx, relay, client, at, withToken, run } = await server(BEHIND_RELAY)
    await withToken()
    const old = relay.active!
    relay.tokens.push("second-token")
    relay.enrollment = { console_host: "demo.hortus.me", web_base_domain: "demo.hortus.app" }
    expect((await run(["enroll", ...at, "--token", "second-token", "--replace"])).stdout).toContain("Connected to")
    await until(() => old.socket.readyState === old.socket.CLOSED)
    const second = activeEnrollment(ctx)!
    expect(relay.active!.hello!.pubkey.toString("base64url")).toBe(second.public_key)
    expect(client.current!.connId).toBe(relay.active!.hello!.conn_id)
    expect(relay.deletions).toBe(0)
  })

  test("a new certificate authority's terms can be accepted on an enrolled server", async () => {
    const { ctx, run, withToken, at } = await server(BEHIND_RELAY)
    await withToken()
    const other = "https://localhost:2/directory"
    editConfig(ctx, ({ relay }) => void (relay.acme.directory_url = other))
    expect((await run(["status"])).stdout).toContain("until someone accepts the terms of service of localhost:2. Run `hortus relay enroll`")
    for (const options of [at, ["--name", "garden"], ["--spki-pin", "0".repeat(64)], ["--token", TOKEN]]) {
      const { code, stdout, stderr } = await run(["enroll", ...options], "y\n")
      expect({ code, stdout }).toEqual({ code: 1, stdout: "" })
      expect(stderr).toMatch(/already enrolled with .* To only accept the terms of service of localhost:2, run `hortus relay enroll` without options\./)
    }
    expect(await run(["enroll"], "n\n")).toMatchObject({ code: 1, stderr: expect.stringContaining("Nothing was changed") })
    expect(acmeAccount(ctx)).toBeUndefined()
    expect(await run(["enroll"], "y\n")).toMatchObject({ code: 0, stdout: expect.stringContaining("now gets its certificates from localhost:2.") })
    expect(acmeAccount(ctx, other)).toMatchObject({ terms_accepted: expect.any(String) })
    expect((await run(["enroll"])).stderr).toContain("already enrolled")
  })
})

describe("a fixed configuration", () => {
  test("the public key is printed first, and --instance-id finishes the enrollment with the names of hortusd.json", async () => {
    const { ctx, relay, at, run } = await server(BEHIND_RELAY)
    const { code, stdout } = await run(["enroll", ...at])
    const { public_key } = pendingEnrollment(ctx)!
    expect(code).toBe(0)
    expect(stdout).toContain(`Public key  ${public_key}\n`)
    expect(stdout).toContain(`hortus relay ${["enroll", ...at].join(" ")} --instance-id <instance ID>`)
    expect((await run(["enroll", ...at])).stdout).toBe(stdout)
    relay.instances = [{ id: "demo", publicKey: public_key, consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }]
    const finished = (await run(["enroll", ...at, "--instance-id", "demo"], "y\n")).stdout
    expect(finished).toContain(`hortus connects to ${relay.endpoint} as "demo". The relay's configuration needs this server's public key`)
    expect(finished).toContain("Connected to")
    expect(finished).not.toMatch(/enrolls this server|is enrolled with/)
    expect(activeEnrollment(ctx)).toMatchObject({ instance_id: "demo", public_key })
    expect(relay.enrollRequests).toEqual([])
  })

  test("an instance ID that the relay doesn't have is named as a reason, with what to do once it is right", async () => {
    const { ctx, relay, at, run } = await server(BEHIND_RELAY)
    await run(["enroll", ...at])
    const { public_key } = pendingEnrollment(ctx)!
    const instance = { publicKey: public_key, consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
    relay.instances = [{ id: "demo", ...instance }]
    expect((await run(["enroll", ...at, "--instance-id", "dmeo"], "y\n")).stdout).toContain("isn't the one you gave with --instance-id")
    relay.instances = [{ id: "dmeo", ...instance }]
    expect((await run(["on"])).stdout).toContain("Connected to")
  })

  test("--name is refused without --token, because nobody would be told the name", async () => {
    const { ctx, at, run } = await server(BEHIND_RELAY)
    for (const more of [[], ["--instance-id", "demo"]]) {
      expect(await run(["enroll", ...at, "--name", "garden", ...more])).toMatchObject({
        code: 1,
        stdout: "",
        stderr: expect.stringContaining("--name only works with --token"),
      })
    }
    expect(pendingEnrollment(ctx)).toBeUndefined()
  })

  test("without names in hortusd.json, or without a printed key, it says what to do first", async () => {
    const { ctx, at, run } = await server()
    expect((await run(["enroll", ...at])).stderr).toMatch(/run `hortus relay enroll --token`.*first set console\.base_url in \S+hortusd\.json/)
    editConfig(ctx, BEHIND_RELAY)
    expect((await run(["enroll", ...at, "--token", TOKEN], "")).code).toBe(1)
    expect((await run(["enroll", ...at, "--instance-id", "demo"])).stderr).toContain("No key of this server is waiting to be enrolled")
  })
})

describe("enrolling in the browser", () => {
  const shown = async (output: () => string) => {
    await until(() => output().includes("Waiting for the approval"))
    return /enter this code:\n\n {2}(\S+)\n/.exec(output())![1]!
  }
  const login = (ctx: Ctx, at: string[], input?: string) => {
    const { child, closed } = startHortus(["relay", "login", ...at], { HORTUS_HOME: ctx.paths.home })
    let output = ""
    child.stdout.on("data", (chunk) => (output += chunk))
    if (input !== undefined) child.stdin.end(input)
    return { child, closed, errors: text(child.stderr), output: () => output }
  }

  test("the code and the key's fingerprint are shown, and the approval leads to the same questions", async () => {
    const { ctx, relay, at } = await server()
    const { output, closed } = login(ctx, at, "y\ny\n")
    const code = await shown(output)
    expect(output()).toContain("https://hortus.test/enroll")
    expect(output()).toContain(keyFingerprint(pendingEnrollment(ctx)!.public_key))
    relay.decide(code, true)
    expect(await closed).toBe(0)
    expect(output()).toContain('as "demo"')
    expect(activeEnrollment(ctx)).toMatchObject({ instance_id: "demo", encrypted_login: null })
  })

  test("an interrupted login goes on with the same code, also when it was approved in the meantime", async () => {
    const { ctx, relay, at } = await server()
    const first = login(ctx, at)
    const code = await shown(first.output)
    first.child.kill("SIGINT")
    await first.closed
    expect(pendingEnrollment(ctx)!.encrypted_login!.includes(code)).toBe(false)
    const second = login(ctx, at)
    expect(await shown(second.output)).toBe(code)
    second.child.kill("SIGINT")
    await second.closed
    relay.decide(code, true)
    const third = login(ctx, at, "y\ny\n")
    expect(await third.closed).toBe(0)
    expect(third.output()).not.toContain("Waiting for the approval")
    expect(relay.instances).toHaveLength(1)
  })

  test("a code that was denied or has expired is said so, and the next try gets a new code and key", async () => {
    const world = await server()
    const isUnchanged = unchanged(world)
    const { ctx, relay, at } = world
    const first = login(ctx, at, "")
    const code = await shown(first.output)
    const { public_key } = pendingEnrollment(ctx)!
    relay.decide(code, false)
    expect(await first.closed).toBe(1)
    expect(await first.errors).toContain("was denied in the browser")
    isUnchanged()
    const second = login(ctx, at, "")
    expect(await shown(second.output)).not.toBe(code)
    expect(pendingEnrollment(ctx)!.public_key).not.toBe(public_key)
    relay.onEnroll = () => ({ status: 200, body: { status: "expired" } })
    expect(await second.closed).toBe(1)
    expect(await second.errors).toContain("The code has expired. Run `hortus relay login` again")
  })

  test("a relay without it names the other ways", async () => {
    const { relay, at, run } = await server()
    relay.onEnroll = () => ({ status: 501, body: { error: "not_offered" } })
    expect((await run(["login", ...at])).stderr).toContain("run `hortus relay enroll --token`")
  })
})

describe("what `hortus relay status` says", () => {
  const order = (ctx: Ctx, name: string, fields: { error: string; retryInMs: number }) =>
    ctx.db.run(
      "INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at, error) VALUES (?, ?, ?, 1, ?, ?)",
      name,
      ctx.config.relay.acme.directory_url,
      new Date().toISOString(),
      new Date(Date.now() + fields.retryInMs).toISOString(),
      fields.error,
    )
  const certificate = (ctx: Ctx, name: string, until: string) =>
    ctx.db.run(
      `INSERT OR REPLACE INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after) VALUES (?, ?, x'00', '', '2020-01-01T00:00:00Z', ?)`,
      name,
      ctx.config.relay.acme.directory_url,
      until,
    )

  async function enrolledServer() {
    const world = await server(BEHIND_RELAY)
    await world.withToken()
    const { ctx, client } = world
    await client.stop()
    ctx.db.run("DELETE FROM relay_acme_orders")
    return { ...world, status: async () => (await world.run(["status"])).stdout }
  }

  test("a certificate that expired isn't called valid, and one that can't be renewed is said to fail", async () => {
    const { ctx, status } = await enrolledServer()
    certificate(ctx, "demo.hortus.me", "2021-03-04T05:06:07Z")
    certificate(ctx, "*.demo.hortus.app", "2099-03-04T05:06:07Z")
    order(ctx, "*.demo.hortus.app", { error: "unreachable", retryInMs: 3_600_000 })
    const said = await status()
    expect(said).toContain("https://demo.hortus.me, the certificate expired on 2021-03-04 05:06 UTC\n")
    expect(said).toContain("https://<name>.demo.hortus.app, certificate valid until 2099-03-04 05:06 UTC\n")
    expect(said).toMatch(
      /The certificate of \*\.demo\.hortus\.app couldn't be renewed\. This server can't reach the certificate authority\. .*The next attempt is at \d{4}-/,
    )
  })

  test("a plan is shown with all its limits, and limits without a plan's name as limits", async () => {
    const { ctx, status } = await enrolledServer()
    savePolicy(ctx, { plan: "oss" })
    expect(await status()).not.toMatch(/Plan|Limits/)
    savePolicy(ctx, { max_web_sites: 1, allow_public_sites: false, custom_domains_allowed: true, max_custom_domains: 2 })
    expect(await status()).toMatch(/ {2}Limits +up to 1 web app, no public apps, up to 2 custom domains\n/)
    savePolicy(ctx, { plan: "free", custom_domains_allowed: false, upgrade_url: "https://hortus.test/plans" })
    expect(await status()).toMatch(/ {2}Plan +free, up to 1 web app, no public apps, no custom domains, change it at https:\/\/hortus\.test\/plans\n/)
  })

  test("while the relay is off, it says how to open the Console without it, also before a restart that would lock everyone out", async () => {
    const { run, ctx, withToken } = await server()
    await withToken()
    await run(["off"])
    const before = (await run(["status"])).stdout
    expect(before).toContain(`Before you restart hortusd, set console.base_url in ${ctx.paths.config} back to http://localhost:7443.`)
    expect(before).not.toContain("Restart hortusd to apply")
    expect(before).toContain(`Before you restart hortusd, set web.base_domain in ${ctx.paths.config} back to null.`)
    ctx.config.console.base_url = "https://demo.hortus.me"
    ctx.config.web.base_domain = "demo.hortus.app"
    const after = (await run(["status"])).stdout
    expect(after).toContain("Nobody can open the Console at https://demo.hortus.me while the Relay is off. To use it without the Relay, set console.base_url")
    expect(after).toContain("Nobody can open web apps under demo.hortus.app while the Relay is off. To use them without the Relay, set web.base_domain")
    editConfig(ctx, (config) => {
      config.console.base_url = "https://hortus.example.net"
      config.web.base_domain = "apps.example.net"
    })
    expect((await run(["status"])).stdout).not.toMatch(/Before you restart|while the Relay is off/)
  })

  test("the SSH command has room for the file of a private certificate authority", async () => {
    const { ctx, status } = await enrolledServer()
    expect(await status()).toContain('ProxyCommand="hortus relay ssh %h"')
    ctx.config.relay.acme.ca_bundle = "/ca.pem"
    expect(await status()).toContain('ProxyCommand="hortus relay ssh --ca <file> %h"')
  })
})

test("options that were given without a value, such as those of unset variables, are refused instead of ignored", async () => {
  const world = await server(BEHIND_RELAY)
  const isUnchanged = unchanged(world)
  for (const [option, message] of [
    ["--ca", "--ca needs the name of a file"],
    ["--instance-id", "--instance-id can't be"],
    ["--name", "--name can't be"],
    ["--endpoint", "The address must be"],
    ["--spki-pin", "--spki-pin must be"],
  ]) {
    expect(await world.run(["enroll", ...world.at, option!, ""])).toEqual({ code: 1, stdout: "", stderr: expect.stringContaining(message!) })
  }
  expect(pendingEnrollment(world.ctx)).toBeUndefined()
  isUnchanged()
})

describe("on and off", () => {
  test("off tells the relay, on comes back with the same enrollment, and both are saved", async () => {
    const { ctx, relay, client, saved, run, withToken } = await server(BEHIND_RELAY)
    await withToken()
    const off = await run(["off"])
    expect(off).toMatchObject({ code: 0, stderr: "" })
    expect(off.stdout).toContain(`Relay use is off. ${relay.endpoint} deleted this server's addresses and custom domains.`)
    expect(off.stdout).toContain("Nobody can open the Console at https://demo.hortus.me while the Relay is off.")
    expect(off.stdout).toContain("Nobody can open web apps under demo.hortus.app while the Relay is off.")
    expect(relay.deletions).toBe(1)
    expect(client.current).toBeNull()
    expect([saved().relay.enabled, ctx.config.relay.enabled]).toEqual([false, false])
    expect((await run(["off"])).stdout).toMatch(/^Relay use is off\.\n/)
    expect((await run(["on"])).stdout).toContain("Connected to")
    expect([saved().relay.enabled, ctx.config.relay.enabled]).toEqual([true, true])
  })

  test("on says why the relay doesn't answer", async () => {
    const { ctx, relay, run, withToken } = await server(BEHIND_RELAY)
    await withToken()
    await run(["off"])
    relay.onUpgrade = () => "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    const { code, stdout } = await run(["on"])
    expect(code).toBe(0)
    expect(stdout).toMatch(/hortus isn't connected to the relay yet\. .*503.* It keeps trying\./)
    expect((await run(["status"])).stdout).toMatch(/State +not connected\. .*503/)
    expect(ctx.config.relay.enabled).toBe(true)
  })

  test("on needs an enrollment, and a Console address that fits a relay", async () => {
    const { ctx, run, withToken } = await server(BEHIND_RELAY)
    expect(await run(["on"])).toMatchObject({ code: 1, stderr: expect.stringContaining("isn't enrolled with a Relay yet") })
    await withToken()
    await run(["off"])
    editConfig(ctx, ({ console }) => void (console.base_url = "http://localhost:7443"))
    expect((await run(["on"])).stderr).toContain(`Set console.base_url to https://demo.hortus.me and web.base_domain to demo.hortus.app in ${ctx.paths.config}`)
    expect(ctx.config.relay.enabled).toBe(false)
  })

  test("on waits for a restart when hortusd.json has names the server doesn't use yet", async () => {
    const { ctx, client, saved, run, withToken } = await server(BEHIND_RELAY)
    await withToken()
    await run(["off"])
    ctx.config.web.base_domain = "old.hortus.app"
    expect((await run(["on"])).stdout).toContain("Restart hortusd to start using the relay.")
    expect([saved().relay.enabled, ctx.config.relay.enabled]).toEqual([true, false])
    expect(client.current).toBeNull()
  })
})

describe("the daemon checks the tool's results itself", () => {
  const post = (ctx: Ctx, path: string, body: object) =>
    new Promise<{ status: number; answer: { error?: string } }>((resolve, reject) => {
      const asking = request({ socketPath: ctx.paths.cliSock, path, method: "POST", headers: { "content-type": "application/json" } }, async (response) =>
        resolve({ status: response.statusCode!, answer: JSON.parse(await text(response)) }),
      )
      asking.on("error", reject).end(JSON.stringify(body))
    })

  test("names that don't fit, another key, terms nobody accepted and a broken hortusd.json leave everything as it was", async () => {
    const world = await server()
    const { ctx, relay, bundle } = world
    const publicKey = beginEnrollment(ctx, relay.endpoint, tokenId(TOKEN))
    const { answer } = await enrollWithToken({ endpoint: relay.endpoint, ca: [relay.ca], pin: null }, TOKEN, { publicKey, version, name: undefined })
    const result = { publicKey, relay: { endpoint: relay.endpoint, ca_bundle: bundle, spki_pin: null }, answer, termsAccepted: DIRECTORY }
    const isUnchanged = unchanged(world)
    const finish = async (changes: object) => {
      const { status, answer } = await post(ctx, "/relay/enroll/finish", { ...result, ...changes })
      expect(status).toBe(409)
      return answer.error
    }
    expect(await finish({ answer: { ...answer, console_host: "a.demo.hortus.app" } })).toContain("names that hortus can't use")
    expect(await finish({ publicKey: "x".repeat(43) })).toContain("Another enrollment was started")
    expect(await finish({ termsAccepted: null })).toContain("nobody has accepted the terms of service of localhost:1")
    expect(await finish({ termsAccepted: "https://other.test/directory" })).toContain("nobody has accepted")
    isUnchanged()
    const text = readFileSync(ctx.paths.config, "utf8")
    writeFileSync(ctx.paths.config, text.slice(0, -5))
    expect(await finish({})).toContain("has a mistake in it")
    expect([activeEnrollment(ctx), acmeAccount(ctx)]).toEqual([undefined, undefined])
    writeFileSync(ctx.paths.config, text)
    isUnchanged()
    expect((await post(ctx, "/relay/enroll/finish", result)).status).toBe(200)
  })

  test("a second enrollment can't be started while the first is in use, unless it replaces it", async () => {
    const { ctx, relay, withToken } = await server(BEHIND_RELAY)
    await withToken()
    const start = { relay: { endpoint: relay.endpoint, ca_bundle: null, spki_pin: null }, login: true }
    expect(await post(ctx, "/relay/enroll/start", start)).toMatchObject({ status: 409, answer: { error: expect.stringContaining("already enrolled") } })
    expect(pendingEnrollment(ctx)).toBeUndefined()
    expect((await post(ctx, "/relay/enroll/start", { ...start, replace: true })).status).toBe(200)
  })

  test("Let's Encrypt is called by its name, with where to read its terms", async () => {
    const { ctx, relay, bundle } = await server(({ relay }) => void (relay.acme.directory_url = "https://acme-v02.api.letsencrypt.org/directory"))
    const publicKey = beginEnrollment(ctx, relay.endpoint, null)
    const answer = { instance_id: "demo", console_host: "demo.hortus.me" }
    const preview = await post(ctx, "/relay/enroll/preview", { publicKey, relay: { endpoint: relay.endpoint, ca_bundle: bundle, spki_pin: null }, answer })
    expect(preview.answer).toMatchObject({ terms: { name: "Let's Encrypt", termsUrl: "https://letsencrypt.org/repository/" } })
  })

  test("accepted terms count only for the certificate authority they were shown for", async () => {
    const { ctx } = await server()
    acceptAcmeTerms(ctx)
    expect((await post(ctx, "/relay/terms", { directoryUrl: "https://other.test/directory" })).status).toBe(409)
    expect(acmeAccount(ctx, "https://other.test/directory")).toBeUndefined()
  })
})

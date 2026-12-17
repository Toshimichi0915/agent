import { randomBytes } from "node:crypto"
import { once } from "node:events"
import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { dispatcherFor, egressFor } from "../src/daemon/core/egress.ts"
import { safeFetch } from "../src/daemon/net/http.ts"
import * as p from "../src/daemon/net/packets.ts"
import { NetStack } from "../src/daemon/net/stack.ts"
import { openServiceChannel, sandboxEgress, serviceAddress } from "../src/daemon/services/network.ts"
import * as services from "../src/daemon/services/services.ts"
import type { VmKind } from "../src/daemon/vm/vm.ts"
import { world } from "./helpers.ts"
import { Guest } from "./netguest.ts"
import { echoServer, fakeServiceVms, listen, serviceContext, serviceInput, serviceUp } from "./service-helpers.ts"
import { sshWorld } from "./ssh-helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { until } from "./web-helpers.ts"

async function setup(w = world(), server = echoServer()) {
  serviceContext(w.ctx)
  const vms = fakeServiceVms(w.ctx, { ports: { 5432: await server } })
  const id = await services.createService(w.ctx, w.alice, w.teamWs, { ...serviceInput({ ports: [5432, 6000] }), enabled: true })
  await serviceUp(w.ctx, w.teamWs, id)
  const sandbox = (kind: Extract<VmKind, "execution" | "shell" | "web" | "check" | "service">, workspaceId = w.teamWs) => {
    const guest = new Guest()
    const stack = new NetStack(guest.link, sandboxEgress(w.ctx, kind, workspaceId))
    cleanup(() => stack.close())
    return guest
  }
  return { ...w, vms, id, sandbox }
}

async function lookup(guest: Guest, name: string, type: "A" | "AAAA" = "A"): Promise<{ rcode: string; addresses: string[]; ttl?: number }> {
  const before = guest.datagrams.length
  guest.udp(p.DNS_IP, 53, dnsPacket.encode({ type: "query", id: 7, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type, name }] }))
  await guest.until(() => guest.datagrams.length > before)
  const reply = dnsPacket.decode(guest.datagrams.at(-1)!.data) as dnsPacket.DecodedPacket & { rcode: string }
  const answers = (reply.answers ?? []) as { data: string; ttl: number }[]
  return { rcode: reply.rcode, addresses: answers.map((answer) => answer.data), ttl: answers[0]?.ttl }
}

test.each(["execution", "shell", "web", "check"] as const)("a %s sandbox reaches a service of its workspace by name", async (kind) => {
  const { sandbox } = await setup()
  const guest = sandbox(kind)
  const { addresses, ttl } = await lookup(guest, "DB.service.hortus")
  expect(addresses).toHaveLength(1)
  expect(addresses[0]).toMatch(/^198\.18\.1\./)
  expect(ttl).toBe(5)
  expect(await lookup(guest, "db.service.hortus", "AAAA")).toMatchObject({ rcode: "NOERROR", addresses: [] })
  const socket = await guest.connect(addresses[0]!, 5432)
  await socket.write(Buffer.from("SELECT 1"))
  await guest.until(() => socket.received.toString() === "SELECT 1")
})

test("ports a service doesn't list, services of other workspaces and unknown names can't be reached", async () => {
  const { sandbox, aliceWs } = await setup()
  const guest = sandbox("execution")
  const address = (await lookup(guest, "db.service.hortus")).addresses[0]!
  await expect(guest.connect(address, 22)).rejects.toThrow("connection refused")
  await expect(guest.connect(address, 6000)).rejects.toThrow("connection refused")
  await expect(guest.connect("198.18.1.200", 5432)).rejects.toThrow("connection refused")
  expect((await lookup(guest, "nope.service.hortus")).rcode).toBe("NXDOMAIN")
  const other = sandbox("execution", aliceWs)
  expect((await lookup(other, "db.service.hortus")).rcode).toBe("NXDOMAIN")
  await expect(other.connect(address, 5432)).rejects.toThrow("connection refused")
})

test("a service that answers and closes right away gets its whole answer through", async () => {
  const answer = randomBytes(600_000)
  let answered = 0
  const server = listen((socket) => socket.end(answered++ % 2 ? answer : "short"))
  const { sandbox } = await setup(world(), server)
  const guest = sandbox("execution")
  const address = (await lookup(guest, "db.service.hortus")).addresses[0]!
  for (let i = 0; i < 20; i++) {
    const socket = guest.socket(address, 5432)
    await guest.until(() => socket.remoteClosed || socket.reset)
    expect(socket.reset).toBe(false)
    expect(socket.received.equals(i % 2 ? answer : Buffer.from("short"))).toBe(true)
    socket.fin()
  }
})

test("sending to a service that already closed the connection resets it", async () => {
  const { sandbox } = await setup(
    world(),
    listen((socket) => socket.end("bye")),
  )
  const guest = sandbox("execution")
  const socket = await guest.connect((await lookup(guest, "db.service.hortus")).addresses[0]!, 5432)
  await guest.until(() => socket.remoteClosed)
  await guest.quiet(50)
  await socket.write(Buffer.from("still there?"))
  await guest.until(() => socket.reset)
})

test("a connection that a service breaks off is reset, not ended as if it were complete", async () => {
  const { sandbox } = await setup(
    world(),
    listen((socket) => socket.write("partial", () => setTimeout(() => socket.resetAndDestroy(), 20))),
  )
  const guest = sandbox("execution")
  const socket = await guest.connect((await lookup(guest, "db.service.hortus")).addresses[0]!, 5432)
  await guest.until(() => socket.reset)
  expect(socket.remoteClosed).toBe(false)
})

test("turning a service off, renaming it or removing a port closes the connections to it", async () => {
  const { ctx, alice, teamWs, id, sandbox } = await setup()
  const guest = sandbox("execution")
  const connect = async (name = "db") => guest.connect((await lookup(guest, `${name}.service.hortus`)).addresses[0]!, 5432)
  const edit = (overrides: object) => services.updateService(ctx, alice, teamWs, id, { ...serviceInput(overrides), enabled: true })
  const first = await connect()
  await edit({ name: "main" })
  await guest.until(() => first.reset || first.remoteClosed)
  await serviceUp(ctx, teamWs, id)
  const second = await connect("main")
  await edit({ name: "main", ports: [6000] })
  await guest.until(() => second.reset || second.remoteClosed)
  await edit({ name: "main", ports: [5432] })
  await serviceUp(ctx, teamWs, id)
  const third = await connect("main")
  await services.setServiceEnabled(ctx, alice, teamWs, id, false)
  await guest.until(() => third.reset || third.remoteClosed)
  expect((await lookup(guest, "main.service.hortus")).rcode).toBe("NXDOMAIN")
})

test("the address of a removed service isn't given to another one right away", async () => {
  const { ctx, alice, teamWs, id } = await setup()
  const address = serviceAddress(ctx, teamWs, "db.service.hortus")
  expect(serviceAddress(ctx, teamWs, "db.service.hortus")).toBe(address)
  await services.deleteService(ctx, alice, teamWs, id)
  const next = await services.createService(ctx, alice, teamWs, { ...serviceInput(), enabled: true })
  await serviceUp(ctx, teamWs, next)
  expect(serviceAddress(ctx, teamWs, "db.service.hortus")).not.toBe(address)
})

test("connections from outside web apps can't use up every connection to the services", async () => {
  const { ctx, teamWs, id } = await setup()
  const open = (client: "web" | "other") => openServiceChannel(ctx, teamWs, services.getService(ctx, id), 5432, client)
  await Promise.all(Array.from({ length: 256 }, () => open("other")))
  await expect(open("other")).rejects.toThrow("Too many connections")
  await Promise.all(Array.from({ length: 10 }, () => open("web")))
})

test("hortus itself, sign-in browsers and page fetches never reach services", async () => {
  const { ctx, teamWs } = await setup()
  ctx.config.network.egress_allow_cidrs = [{ cidr: "198.18.0.0/15" }]
  for (const target of [{ allow: "none" }, { allow: "global" }, { allow: "workspace", workspaceId: teamWs }] as const) {
    const options = { dispatcher: dispatcherFor(ctx, target), redirects: { max: 0 } }
    await expect(safeFetch("http://db.service.hortus:5432/", options)).rejects.toThrow()
    await expect(safeFetch("http://198.18.1.1:5432/", options)).rejects.toThrow()
  }
  expect(egressFor(ctx, { allow: "global" }).internal).toBeUndefined()
})

test("an SSH tunnel reaches a service by name, and only the ports it lists", async () => {
  const w = await sshWorld()
  const { ctx, teamWs, id } = await setup(w)
  const client = await w.connect(w.keys.bob, teamWs)
  const tunnel = (host: string, port: number) =>
    new Promise<import("ssh2").ClientChannel>((resolve, reject) =>
      client.forwardOut("127.0.0.1", 1, host, port, (error, channel) => (error ? reject(error) : resolve(channel))),
    )
  const channel = await tunnel("db.service.hortus", 5432)
  channel.write("ping")
  const [answer] = (await once(channel, "data")) as [Buffer]
  expect(answer.toString()).toBe("ping")
  await expect(tunnel("db.service.hortus", 9999)).rejects.toThrow()
  await expect(tunnel("nope.service.hortus", 5432)).rejects.toThrow()
  await services.setServiceEnabled(ctx, w.alice, teamWs, id, false)
  if (!channel.closed) await once(channel, "close")
})

test("a service restarting in a new sandbox is reachable again at the same address", async () => {
  const { ctx, teamWs, id, vms, sandbox } = await setup()
  const guest = sandbox("execution")
  const address = (await lookup(guest, "db.service.hortus")).addresses[0]!
  vms[0]!.crash()
  await until(() => ctx.runtime.serviceVms.get(teamWs)?.status !== "running", "the sandbox to stop")
  await expect(guest.connect(address, 5432)).rejects.toThrow("connection refused")
  await until(() => vms.length === 2, "the new sandbox")
  await serviceUp(ctx, teamWs, id)
  const socket = await guest.connect(address, 5432)
  await socket.write(Buffer.from("back"))
  await guest.until(() => socket.received.toString() === "back")
})

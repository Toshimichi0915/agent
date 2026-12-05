import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { bootLoginVm, previewLoginVm, saveLoginVm, startLoginVm } from "../src/daemon/core/loginvm.ts"
import { openJson } from "../src/daemon/crypto.ts"
import type { Vm } from "../src/daemon/vm/vm.ts"
import { connectVnc } from "../src/daemon/vm/vnc.ts"
import { world } from "./helpers.ts"
import { cleanup, serveSite, vmContext, vmsUsable } from "./vm-helpers.ts"

const PAGE = `<!doctype html><title>Sign in</title>
<textarea style="position: fixed; inset: 0; width: 100%; height: 100%; border: 0; background: rgb(10, 200, 30)" oninput="localStorage.setItem('typed', this.value)"></textarea>
<script>localStorage.setItem("token", "local-secret")</script>`

async function rfbSession(vm: Vm) {
  let received = Buffer.alloc(0)
  const link = await connectVnc(vm, (chunk, sent) => {
    received = Buffer.concat([received, chunk])
    sent()
  })
  const take = async (bytes: number) => {
    for (const deadline = Date.now() + 10_000; received.length < bytes; await sleep(10))
      if (Date.now() > deadline) throw new Error(`the screen sent only ${received.length} of ${bytes} bytes`)
    const head = received.subarray(0, bytes)
    received = received.subarray(bytes)
    return head
  }
  return { link, take }
}

async function handshake(vm: Vm) {
  const { link, take } = await rfbSession(vm)
  expect((await take(12)).toString()).toBe("RFB 003.008\n")
  link.write(Buffer.from("RFB 003.008\n"))
  const types = await take(1)
  expect([...(await take(types[0]!))]).toContain(1)
  link.write(Buffer.from([1]))
  expect((await take(4)).readUInt32BE()).toBe(0)
  link.write(Buffer.from([1]))
  const init = await take(24)
  await take(init.readUInt32BE(20))
  return { link, take, width: init.readUInt16BE(0), height: init.readUInt16BE(2) }
}

test.skipIf(!vmsUsable())(
  "a Login VM shows a real browser over hortus.vnc, reconnects cleanly and saves the captured sign-in",
  { timeout: 120_000 },
  async () => {
    const { ctx } = vmContext()
    const { alice } = world(ctx)
    await serveSite(ctx, (_req, res) =>
      res.setHeader("content-type", "text/html").setHeader("set-cookie", ["session=cookie-secret-123456; Path=/; HttpOnly", "other=1; Path=/"]).end(PAGE),
    )
    const target = { targetScope: `user:${alice.id}` as const, targetCredentialId: null, workspaceId: null }
    const login = startLoginVm(ctx, alice, target, () => bootLoginVm(ctx, target, "http://site.test/welcome"))
    cleanup(() => ctx.runtime.destroyLoginVms(() => true))
    const vm = (await login.guest) as Vm
    expect(vm.kind).toBe("login")

    const facts = await vm.exec.call("bash", {
      command:
        "id -u; ls /dev/virtio-ports; ss -Hltn | wc -l; grep -c virtiofs /proc/mounts; ps -eo user:12,args | grep -E '[X]vfb|[x]11vnc|[c]hrome' | grep -vc '^agent '; ps -eo args | grep -c -- '--no-[s]andbox'",
    })
    expect(facts.output.trim().split("\n")).toEqual(["1000", "hortus.exec", "hortus.vnc", "0", "0", "0", "0"])

    const first = await handshake(vm)
    expect([first.width, first.height]).toEqual([1280, 800])
    first.link.write(Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]))
    const request = Buffer.alloc(10)
    request.writeUInt8(3)
    request.writeUInt16BE(1280, 6)
    request.writeUInt16BE(800, 8)
    const green = Buffer.from([30, 200, 10])
    let painted = 0
    for (let attempt = 0; attempt < 50 && painted < 1280 * 400; attempt++) {
      await sleep(attempt ? 200 : 0)
      first.link.write(request)
      const update = await first.take(16)
      expect([update[0], update.readUInt16BE(2), update.readUInt16BE(8), update.readUInt16BE(10), update.readInt32BE(12)]).toEqual([0, 1, 1280, 800, 0])
      const pixels = await first.take(1280 * 800 * 4)
      painted = 0
      for (let offset = 0; offset < pixels.length; offset += 4) if (pixels.subarray(offset, offset + 3).equals(green)) painted++
    }
    expect(painted).toBeGreaterThan(1280 * 400)

    const pointer = (buttons: number) => Buffer.from([5, buttons, 640 >> 8, 640 & 255, 500 >> 8, 500 & 255])
    const key = (character: string, down: number) => Buffer.from([4, down, 0, 0, 0, 0, 0, character.charCodeAt(0)])
    for (const message of [pointer(0), pointer(1), pointer(0), ...[..."hi"].flatMap((character) => [key(character, 1), key(character, 0)])])
      first.link.write(message)
    const typed = async () => JSON.stringify((await vm.exec.call("storage_state", {})).origins)
    for (const deadline = Date.now() + 10_000; !(await typed()).includes('{"name":"typed","value":"hi"}'); await sleep(100))
      expect(Date.now()).toBeLessThan(deadline)
    first.link.write(request)

    first.link.close()
    const second = await handshake(vm)
    expect([second.width, second.height]).toEqual([1280, 800])
    second.link.close()

    const preview = await previewLoginVm(ctx, alice, login.id, ["site.test", "ite.test"])
    expect(preview.domains).toEqual([
      { domain: "site.test", cookies: 2, origins: 1 },
      { domain: "ite.test", cookies: 0, origins: 0 },
    ])
    expect(JSON.stringify(preview)).not.toContain("secret")

    const id = await saveLoginVm(ctx, alice, login.id, {
      name: "site-login",
      description: "",
      targetDomains: ["site.test"],
      confidentiality: "PRIVATE",
      acl: [],
    })
    const row = ctx.db.get<{ kind: string; encrypted_blob: Buffer }>("SELECT * FROM credentials WHERE id = ?", id)!
    const saved = openJson<{ cookies: { name: string; value: string; domain: string; httpOnly: boolean }[]; origins: unknown[] }>(ctx.key, row.encrypted_blob)
    expect(saved.cookies.map(({ name, value, domain, httpOnly }) => ({ name, value, domain, httpOnly })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "other", value: "1", domain: "site.test", httpOnly: false },
      { name: "session", value: "cookie-secret-123456", domain: "site.test", httpOnly: true },
    ])
    expect(saved.origins).toEqual([
      {
        origin: "http://site.test",
        localStorage: [
          { name: "token", value: "local-secret" },
          { name: "typed", value: "hi" },
        ],
      },
    ])
    expect(ctx.runtime.loginVms.size).toBe(0)
    await vm.exited
  },
)

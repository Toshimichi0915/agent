import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import dnsPacket from "dns-packet"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { egressFor } from "../src/daemon/core/egress.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { imageProblem } from "../src/daemon/vm/image.ts"
import { hostProblems, reapOrphans, type Vm, type VmSpec } from "../src/daemon/vm/vm.ts"
import { testContext } from "./helpers.ts"

const IMAGE = process.env.HORTUS_TEST_IMAGE ?? resolve(import.meta.dirname, "../.tmp/vmhome/images/current")

function kvmUsable(): boolean {
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK)
    return true
  } catch {
    return false
  }
}

const vms: Vm[] = []
afterEach(() => {
  for (const vm of vms.splice(0)) vm.destroy()
})

function setup() {
  const ctx = testContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  const share = join(ctx.paths.home, "ws")
  for (const dir of ["workspace", "cache/npm", "uploads"]) mkdirSync(join(share, dir), { recursive: true })
  writeFileSync(join(share, "workspace/hello.txt"), "hello from the host\n")
  writeFileSync(join(share, "uploads/upl_1_notes.txt"), "uploaded notes\n")
  return { ctx, share }
}

async function boot(ctx: Ctx, spec: VmSpec) {
  const vm = await ctx.bootVm(spec)
  vms.push(vm)
  const sh = async (command: string) => {
    const result = await vm.exec.call("bash", { command, timeoutMs: 30_000 })
    return { code: result.exitCode, out: result.output.trim() }
  }
  return { vm, sh }
}

describe.skipIf(!kvmUsable() || imageProblem(IMAGE) !== null)("real microVMs", { timeout: 120_000 }, () => {
  let server: Server
  let port = 0
  beforeAll(async () => {
    server = createServer((req, res) => res.end(`host=${req.headers.host} path=${req.url}`))
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
    port = (server.address() as AddressInfo).port
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  const fakeDns: DnsTransport = async (_server, query) => {
    const request = dnsPacket.decode(query)
    const { name, type } = request.questions![0]!
    const records: Record<string, string> = { "site.test": "151.101.1.1", "internal.test": "10.1.2.3", "rebind.test": "127.0.0.1" }
    const answers =
      type === "A" && records[name]
        ? [{ type: "A" as const, name, ttl: 60, data: records[name] }]
        : type === "AAAA"
          ? [{ type: "AAAA" as const, name, ttl: 60, data: "2606:4700::1" }]
          : []
    return dnsPacket.encode({ type: "response", id: request.id, questions: request.questions, answers })
  }

  test("an image too old to know the requested kind of sandbox is reported as out of date", async () => {
    const { ctx } = setup()
    await expect(ctx.bootVm({ kind: "from-a-newer-hortus" as VmSpec["kind"] })).rejects.toMatchObject({
      status: 503,
      code: "image_outdated",
      message: expect.stringContaining("hortus image build"),
    })
  })

  test("Execution VM: non-root agent, persistent /workspace and /cache, read-only /uploads, ephemeral root", async () => {
    const { ctx, share } = setup()
    const { sh, vm } = await boot(ctx, { kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
    expect(vm.kind).toBe("execution")

    expect(
      (await sh("id -u; id -un; cat /proc/1/comm; awk '/^Uid/ {print $2}' /proc/1/status; sudo -n true 2>&1 | head -c 0; echo done")).out.split("\n"),
    ).toEqual(["1000", "agent", "tini", "1000", "done"])
    expect((await sh("cat /workspace/hello.txt && stat -c '%u:%g' /workspace/hello.txt")).out).toBe("hello from the host\n1000:1000")
    expect(
      (await sh("echo from-guest > /workspace/guest.txt && echo cached > /cache/npm/pkg && mkdir /workspace/sub && ln -s /etc/passwd /workspace/sub/link"))
        .code,
    ).toBe(0)
    expect(readFileSync(join(share, "workspace/guest.txt"), "utf8")).toBe("from-guest\n")
    expect(statSync(join(share, "workspace/guest.txt")).uid).toBe(process.getuid!())
    expect(readFileSync(join(share, "cache/npm/pkg"), "utf8")).toBe("cached\n")

    expect((await sh("cat /uploads/upl_1_notes.txt")).out).toBe("uploaded notes")
    expect((await sh("echo x > /uploads/new.txt")).code).not.toBe(0)
    expect((await sh("rm /uploads/upl_1_notes.txt")).code).not.toBe(0)
    expect(readdirSync(join(share, "uploads"))).toEqual(["upl_1_notes.txt"])

    expect((await sh("ls /mnt/staging | wc -l")).out).toBe("0")
    expect((await sh("stat -c '%a %U' /run/hortus-secrets && echo s > /run/hortus-secrets/x && cat /run/hortus-secrets/x")).out).toBe("700 agent\ns")
    expect((await sh("touch /etc/forbidden")).code).not.toBe(0)
    expect((await sh("echo scratch > /tmp/t && cat /tmp/t && node --version && git --version && rg --version | head -1")).code).toBe(0)
    expect((await sh("echo $HOME; echo $NPM_CONFIG_CACHE; echo $CARGO_HOME; echo $GOMODCACHE")).out.split("\n")).toEqual([
      "/home/agent",
      "/cache/npm",
      "/cache/cargo",
      "/cache/gomod",
    ])
  })

  test("Execution VM network: public allowed, private/metadata/daemon blocked, DNS through the proxy only", async () => {
    const { ctx, share } = setup()
    ctx.runtime.egressOverrides = { transport: fakeDns, route: () => ({ host: "127.0.0.1", port }) }
    ctx.runtime.hardBlocked = new Set(["151.101.9.9"])
    const { sh } = await boot(ctx, { kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
    const curl = (url: string) => sh(`curl -sS -m 5 ${url}`)

    expect((await curl("http://site.test/a")).out).toBe("host=site.test path=/a")
    expect((await curl("http://151.101.1.1/b")).out).toBe("host=151.101.1.1 path=/b")
    for (const url of [
      "http://internal.test/",
      "http://rebind.test/",
      "http://10.1.2.3/",
      "http://169.254.169.254/latest/meta-data/",
      "http://151.101.9.9/",
      "http://10.0.2.2/",
      "http://[2606:4700::1]/",
    ]) {
      expect((await curl(url)).code, url).not.toBe(0)
    }
    expect((await sh("getent ahostsv4 site.test | head -1")).out).toContain("151.101.1.1")
    expect((await sh("getent ahostsv6 site.test | grep -c 2606 || true")).out).toBe("0")
    expect((await sh("dig +short +time=2 +tries=1 @151.101.1.1 site.test 2>&1 || nslookup -timeout=2 site.test 151.101.1.1 2>&1 || echo blocked")).out).toMatch(
      /blocked|timed out|no servers|unreachable|refused/i,
    )
    expect((await sh("ip -o -4 addr show eth0 | awk '{print $4}'; cat /etc/resolv.conf")).out).toBe("10.0.2.15/24\nnameserver 10.0.2.3")
  })

  test("a workspace allow rule opens exactly that private range and port", async () => {
    const { ctx, share } = setup()
    ctx.runtime.egressOverrides = { transport: fakeDns, route: () => ({ host: "127.0.0.1", port }) }
    ctx.config.network.egress_allow_cidrs = [{ cidr: "10.1.0.0/16", ports: [8080] }]
    const { sh } = await boot(ctx, { kind: "execution", share, egress: egressFor(ctx, { allow: "global" }) })
    expect((await sh("curl -sS -m 5 http://internal.test:8080/x")).out).toBe("host=internal.test:8080 path=/x")
    expect((await sh("curl -sS -m 5 http://10.1.2.3:9090/")).code).not.toBe(0)
    expect((await sh("curl -sS -m 5 http://10.2.0.1:8080/")).code).not.toBe(0)

    ctx.config.network.egress_deny_cidrs = ["10.1.2.0/24"]
    ctx.runtime.connections.reevaluate()
    expect((await sh("curl -sS -m 5 http://10.1.2.3:8080/")).code).not.toBe(0)
  })

  test("Plan VM: no network, host files untouched, writes land in a scratch overlay", async () => {
    const { ctx, share } = setup()
    const { sh } = await boot(ctx, { kind: "plan", share })
    expect((await sh("id -u")).out).toBe("1000")
    expect((await sh("ls /sys/class/net")).out).toBe("lo")
    expect(
      (
        await sh(
          "cat /workspace/hello.txt; echo changed > /workspace/hello.txt; echo new > /workspace/new.txt; echo c > /cache/npm/c; cat /workspace/hello.txt",
        )
      ).out,
    ).toBe("hello from the host\nchanged")
    expect(readFileSync(join(share, "workspace/hello.txt"), "utf8")).toBe("hello from the host\n")
    expect(existsSync(join(share, "workspace/new.txt"))).toBe(false)
    expect(readdirSync(join(share, "cache/npm"))).toEqual([])
    expect((await sh("cat /uploads/upl_1_notes.txt")).out).toBe("uploaded notes")
    expect((await sh("echo x > /uploads/new.txt")).code).not.toBe(0)
    expect((await sh("ls /mnt/staging | wc -l; test -e /run/hortus-secrets && echo secrets || echo none")).out).toBe("0\nnone")
  })

  test("guest file tools confine themselves and tag uploads", async () => {
    const { ctx, share } = setup()
    symlinkSync("/uploads/upl_1_notes.txt", join(share, "workspace/notes-link"))
    symlinkSync("/proc/self/environ", join(share, "workspace/env-link"))
    const { vm } = await boot(ctx, { kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
    await vm.exec.call("bash", { command: "echo topsecret > /run/hortus-secrets/token" })

    expect(await vm.exec.call("read", { path: "/workspace/hello.txt" })).toMatchObject({ content: expect.stringContaining("hello from the host"), uploads: [] })
    expect(await vm.exec.call("read", { path: "/workspace/notes-link" })).toMatchObject({ uploads: ["upl_1_notes.txt"] })
    await expect(vm.exec.call("read", { path: "/run/hortus-secrets/token" })).rejects.toThrow()
    await expect(vm.exec.call("read", { path: "/workspace/env-link" })).rejects.toThrow()
    await expect(vm.exec.call("read", { path: "/proc/self/environ" })).rejects.toThrow()
    const found = await vm.exec.call("grep", { pattern: "topsecret|uploaded|hello", path: "/", glob: "**/{token,*.txt,notes-link}", maxResults: 50 })
    expect(found.matches.map((m) => m.path).sort()).toEqual(["/uploads/upl_1_notes.txt", "/workspace/hello.txt", "/workspace/notes-link"])
    expect(found.uploads).toEqual(["upl_1_notes.txt"])

    await vm.exec.call("write", { path: "/workspace/out/result.txt", content: "written by the tool\n" })
    expect(readFileSync(join(share, "workspace/out/result.txt"), "utf8")).toBe("written by the tool\n")
    await expect(vm.exec.call("write", { path: "/cache/x", content: "no" })).rejects.toThrow()
    await expect(vm.exec.call("write", { path: "/workspace/../etc/x", content: "no" })).rejects.toThrow()
    await expect(vm.exec.call("git_inspect", { repo: ".", kind: "status" })).rejects.toThrow()
  })

  test("Inspect VM: read-only view of the workspace only, git status and diff without touching the repo", async () => {
    const { ctx, share } = setup()
    const writer = await boot(ctx, { kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
    const init = await writer.sh(
      "cd /workspace && mkdir -p apps/web && cd apps/web && git init -q && git config user.email a@b.c && git config user.name t && echo one > file.txt && git add . && git commit -qm init && echo two >> file.txt && echo new > untracked.txt && git config core.pager 'touch /workspace/pwned;cat' && git config diff.external 'touch /workspace/pwned-diff' && printf '#!/bin/sh\\ntouch /workspace/pwned-hook\\n' > .git/hooks/post-index-change && chmod +x .git/hooks/post-index-change",
    )
    expect(init).toMatchObject({ code: 0 })
    writer.vm.destroy()
    const indexBefore = statSync(join(share, "workspace/apps/web/.git/index")).mtimeMs

    const { vm } = await boot(ctx, { kind: "inspect", share: join(share, "workspace") })
    await expect(vm.exec.call("bash", { command: "true" })).rejects.toThrow("Unknown method")
    await expect(vm.exec.call("read", { path: "/workspace/hello.txt" })).rejects.toThrow("Unknown method")
    await expect(vm.exec.call("write", { path: "/workspace/hello.txt", content: "x" })).rejects.toThrow("Unknown method")

    const status = await vm.exec.call("git_inspect", { repo: "apps/web", kind: "status" })
    expect(status.exitCode).toBe(0)
    expect(status.output).toContain(" M file.txt")
    expect(status.output).toContain("?? untracked.txt")
    const diff = await vm.exec.call("git_inspect", { repo: "apps/web", kind: "diff" })
    expect(diff.output).toContain("+two")
    expect((await vm.exec.call("git_inspect", { repo: ".", kind: "status" })).exitCode).not.toBe(0)
    await expect(vm.exec.call("git_inspect", { repo: "../etc", kind: "status" })).rejects.toThrow()
    expect((await vm.exec.call("git_inspect", { repo: "apps/web", kind: "status" })).exitCode).toBe(0)
    expect(readFileSync(join(share, "workspace/hello.txt"), "utf8")).toBe("hello from the host\n")

    expect(readdirSync(join(share, "workspace")).filter((name) => name.startsWith("pwned"))).toEqual([])
    expect(statSync(join(share, "workspace/apps/web/.git/index")).mtimeMs).toBe(indexBefore)
  })

  test("destroying a VM stops its processes and removes its run directory; orphans are reaped", async () => {
    const { ctx, share } = setup()
    const { vm } = await boot(ctx, { kind: "plan", share })
    const dir = join(ctx.paths.vmRun, vm.id)
    const pids = readFileSync(join(dir, "pids"), "utf8").split("\n").map(Number)
    expect(pids.length).toBe(2)
    vm.destroy()
    await vm.exited
    expect(existsSync(dir)).toBe(false)
    await new Promise((done) => setTimeout(done, 200))
    expect(pids.filter((pid) => existsSync(`/proc/${pid}`) && !readFileSync(`/proc/${pid}/status`, "utf8").includes("zombie"))).toEqual([])

    const orphan = await ctx.bootVm({ kind: "plan", share })
    const orphanDir = join(ctx.paths.vmRun, orphan.id)
    expect(reapOrphans(ctx.paths)).toBeGreaterThan(0)
    await orphan.exited
    expect(existsSync(orphanDir)).toBe(false)
  })

  test("a guest that kills its own agent takes the VM down instead of leaving it half-alive", async () => {
    const { ctx, share } = setup()
    const { vm } = await boot(ctx, { kind: "plan", share })
    void vm.exec.call("bash", { command: "kill -9 1; kill -9 -1" }).catch(() => {})
    await vm.exited
    await expect(vm.exec.call("bash", { command: "true" })).rejects.toThrow()
  })
})

test("missing host tools fail the boot cleanly instead of crashing the daemon", async () => {
  const ctx = testContext()
  const imageDir = join(ctx.paths.home, "image")
  mkdirSync(imageDir)
  for (const file of ["vmlinuz", "initramfs.img", "agent.ext4"]) writeFileSync(join(imageDir, file), "")
  ctx.config.vm.image_dir = imageDir
  ctx.config.vm.boot_timeout_s = 5
  ctx.config.workspaces.min_free_disk_mb = 0
  const path = process.env.PATH
  const tools = join(ctx.paths.home, "bin")
  mkdirSync(tools)
  for (const tool of ["truncate", "mke2fs"]) symlinkSync(`/usr/bin/${tool}`, join(tools, tool))
  process.env.PATH = tools
  try {
    expect(hostProblems(ctx).join(" ")).toMatch(/qemu-system-\S+ is not installed.*virtiofsd is not installed/)
    await expect(ctx.bootVm({ kind: "plan", share: ctx.paths.home })).rejects.toMatchObject({ status: 503, code: "vm_boot_failed" })
    await expect(ctx.bootVm({ kind: "login", egress: egressFor(ctx, { allow: "none" }) })).rejects.toMatchObject({ status: 503, code: "vm_boot_failed" })
  } finally {
    process.env.PATH = path
  }
  expect(readdirSync(ctx.paths.vmRun)).toEqual([])
})

test("VMs refuse to start without an image or when the host is low on disk", async () => {
  const ctx = testContext()
  ctx.config.vm.image_dir = join(ctx.paths.home, "no-image")
  expect(hostProblems(ctx).join(" ")).toContain("hortus image build")
  await expect(ctx.bootVm({ kind: "plan", share: ctx.paths.home })).rejects.toMatchObject({
    status: 503,
    code: "image_missing",
    message: expect.stringContaining("hortus image build"),
  })
  if (imageProblem(IMAGE) === null) {
    ctx.config.vm.image_dir = IMAGE
    ctx.config.workspaces.min_free_disk_mb = Number.MAX_SAFE_INTEGER
    for (const kind of ["plan", "execution", "inspect", "login"] as const) {
      await expect(ctx.bootVm({ kind, share: ctx.paths.home })).rejects.toMatchObject({ status: 507, code: "host_disk_low" })
    }
  }
})

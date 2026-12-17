import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { MockAgent } from "undici"
import { expect, test } from "vitest"

import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { sandboxEgress } from "../src/daemon/services/network.ts"
import { serviceVmOf, shutdownServices } from "../src/daemon/services/sandbox.ts"
import * as services from "../src/daemon/services/services.ts"
import { DISK_DAMAGED } from "../src/daemon/vm/vm.ts"
import { envCredential, world } from "./helpers.ts"
import { newVolume, serviceInput, serviceUp } from "./service-helpers.ts"
import { cleanup, IMAGE, vmsUsable } from "./vm-helpers.ts"
import { until } from "./web-helpers.ts"

const PACK = `tar czhf /workspace/layer.tar.gz --ignore-failed-read \
  /usr/bin/perl /bin/sh /usr/bin/cat $(ldd /usr/bin/perl /bin/sh /usr/bin/cat | grep -o '/[^ ]*' | grep -v : | sort -u) \
  $(dirname $(perl -MSocket -e 'print $INC{"Socket.pm"}')) 2>/dev/null; test -s /workspace/layer.tar.gz`
const COUNTER = `
use Socket; $| = 1;
open(my $in, "<", "/data/starts"); my $starts = ($in ? <$in> : 0) + 1;
open(my $out, ">", "/data/starts") or die "can't write: $!"; print $out $starts; close $out;
$SIG{TERM} = sub { exit 0 };
socket(S, PF_INET, SOCK_STREAM, 0); setsockopt(S, SOL_SOCKET, SO_REUSEADDR, 1);
bind(S, sockaddr_in(5000, INADDR_ANY)) or die; listen(S, 5);
print "started $starts times with $ENV{TOKEN}\\n";
while (accept(C, S)) { print C "start $starts as $> mode $ENV{MODE}\\n"; close C }
`
const READER = `
use Socket; $| = 1; $SIG{TERM} = sub { exit 0 };
socket(S, PF_INET, SOCK_STREAM, 0); setsockopt(S, SOL_SOCKET, SO_REUSEADDR, 1);
bind(S, sockaddr_in(5000, INADDR_ANY)) or die; listen(S, 5);
while (accept(C, S)) { my $in; my $note = open($in, "<", "/data/note") ? <$in> : "nothing"; print C "$note\\n"; close C }
`
const WRITER = `$| = 1; $SIG{TERM} = sub { exit 0 }; open(my $out, ">", "/data/note") or die; print $out "hello"; close $out; print "written\\n"; sleep 1 while 1`
const digest = (data: Buffer | string) => `sha256:${createHash("sha256").update(data).digest("hex")}`

async function setup() {
  const w = world()
  const { ctx, teamWs } = w
  Object.assign(ctx.config.vm, { image_dir: IMAGE, mem_mb: 2048, scratch_mb: 4096, service_mem_mb: 1024, service_disk_mb: 4096 })
  ctx.config.workspaces.min_free_disk_mb = 0
  cleanup(() => void shutdownServices(ctx))
  const share = ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", teamWs)!.fs_path
  mkdirSync(join(share, "workspace"), { recursive: true })
  const vm = await ctx.bootVm({ kind: "execution", share, egress: sandboxEgress(ctx, "execution", teamWs) })
  cleanup(() => vm.destroy())
  const sh = async (command: string) => {
    const { exitCode, output } = await vm.exec.call("bash", { command, timeoutMs: 100_000 })
    return { code: exitCode, out: output.trim() }
  }
  expect((await sh(PACK)).code).toBe(0)
  const layer = readFileSync(join(share, "workspace", "layer.tar.gz"))
  publish(w, layer)
  const ask = () => sh("cat < /dev/tcp/perl.service.hortus/5000")
  const perl = (code: string, input: object = {}) =>
    serviceInput({
      name: "perl",
      image: "acme/perl:1",
      ports: [5000],
      entrypoint: "perl",
      command: "-e 'eval $ENV{CODE}; die $@'",
      env: [
        { key: "MODE", value: "dev" },
        { key: "CODE", value: code },
      ],
      mounts: [newVolume("data")],
      ...input,
    })
  const settled = (id: string) =>
    until(() => ["running", "crash_loop"].includes(serviceVmOf(ctx, teamWs)?.processes.get(id)?.state ?? ""), "the service", 120_000)
  return { ...w, sh, ask, perl, settled }
}

test.skipIf(!vmsUsable())(
  "a damaged services disk is named as such on every start",
  async () => {
    const { ctx } = world()
    Object.assign(ctx.config.vm, { image_dir: IMAGE, service_mem_mb: 1024 })
    ctx.config.workspaces.min_free_disk_mb = 0
    const file = join(ctx.paths.home, "services.ext4")
    writeFileSync(file, Buffer.alloc(32 << 20, 0x5a))
    for (let i = 0; i < 12; i++) await expect(ctx.bootVm({ kind: "service", disk: { file, format: false } })).rejects.toMatchObject({ code: DISK_DAMAGED })
  },
  120_000,
)

function publish({ ctx }: ReturnType<typeof world>, layer: Buffer) {
  const config = JSON.stringify({ architecture: "amd64", os: "linux", config: { Env: ["PATH=/usr/bin:/bin"] }, rootfs: { type: "layers", diff_ids: [] } })
  const manifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", size: config.length, digest: digest(config) },
    layers: [{ mediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip", size: layer.length, digest: digest(layer) }],
  })
  const upstream = new MockAgent()
  upstream.disableNetConnect()
  const hub = upstream.get("https://registry-1.docker.io")
  const type = "application/vnd.docker.distribution.manifest.v2+json"
  for (const ref of ["1", digest(manifest)]) {
    hub
      .intercept({ path: `/v2/acme/perl/manifests/${ref}` })
      .reply(200, manifest, { headers: { "content-type": type } })
      .persist()
  }
  for (const blob of [Buffer.from(config), layer]) {
    hub
      .intercept({ path: `/v2/acme/perl/blobs/${digest(blob)}` })
      .reply(200, blob, { headers: { "content-length": String(blob.length) } })
      .persist()
  }
  ctx.runtime.dispatchers.set("none", upstream as unknown as NonNullable<ReturnType<typeof ctx.runtime.dispatchers.get>>)
}

test.skipIf(!vmsUsable())(
  "a service runs in a real sandbox, keeps its volume across restarts and is reachable by name, also from a container in an Execution sandbox",
  async () => {
    const { ctx, alice, team, teamWs, sh, ask, perl, settled } = await setup()
    const token = envCredential(ctx, alice, `group:${team}`, "api", ["TOKEN"])
    setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
    const spec = perl(COUNTER, { credentialIds: [token], healthcheck: "cat /data/starts", memoryMb: 128 })
    const id = await services.createService(ctx, alice, teamWs, { ...spec, enabled: true })
    const logs = () =>
      services
        .serviceLogs(ctx, alice, teamWs, id, 0)
        .lines.map((line) => line.text)
        .join("\n")
    await settled(id)
    expect(logs()).toContain("started 1 times with [REDACTED:api]")
    await serviceUp(ctx, teamWs, id)
    expect(await ask()).toEqual({ code: 0, out: "start 1 as 0 mode dev" })
    expect((await sh("cat < /dev/tcp/perl.service.hortus/5001")).code).not.toBe(0)

    const inside = await sh(
      `podman run --rm docker.io/acme/perl:1 perl -MSocket -e 'socket(S, PF_INET, SOCK_STREAM, 0); connect(S, sockaddr_in(5000, inet_aton("perl.service.hortus"))) or die $!; print <S>' 2>/workspace/err; tail -3 /workspace/err`,
    )
    expect(inside.out).toContain("start 1 as 0 mode dev")

    await services.restartService(ctx, alice, teamWs, id)
    await until(() => logs().includes("started 2 times"), "the restart", 60_000)
    await serviceUp(ctx, teamWs, id)
    expect((await ask()).out).toBe("start 2 as 0 mode dev")

    await services.stopServiceSandbox(ctx, alice, teamWs)
    expect((await sh("cat < /dev/tcp/perl.service.hortus/5000")).code).not.toBe(0)
    await services.startServiceSandbox(ctx, alice, teamWs)
    await until(() => logs().includes("started 3 times"), "the third start", 120_000)

    await services.setServiceEnabled(ctx, alice, teamWs, id, false)
    await until(() => serviceVmOf(ctx, teamWs)?.status === "stopped", "the sandbox to stop", 60_000)
    expect(await services.pruneImages(ctx, alice, teamWs)).toBeGreaterThanOrEqual(0)
    await services.deleteService(ctx, alice, teamWs, id)
    await services.deleteVolume(ctx, alice, teamWs, services.volumeNamed(ctx, teamWs, "data")!.id)
    expect(services.volumeViews(ctx, [teamWs])).toEqual([])
  },
  360_000,
)

test.skipIf(!vmsUsable())(
  "a service that only reads a volume sees what the writing service puts there, also when the reader started first",
  async () => {
    const { ctx, alice, teamWs, ask, perl, settled } = await setup()
    const writer = await services.createService(ctx, alice, teamWs, { ...perl(WRITER, { name: "writer", ports: [] }), enabled: false })
    const volumeId = services.volumeNamed(ctx, teamWs, "data")!.id
    const reader = await services.createService(ctx, alice, teamWs, {
      ...perl(READER, { mounts: [{ ...newVolume("", "/data", true), volumeId }] }),
      enabled: true,
    })
    await settled(reader)
    await serviceUp(ctx, teamWs, reader)
    expect(await ask()).toEqual({ code: 0, out: "nothing" })
    await services.setServiceEnabled(ctx, alice, teamWs, writer, true)
    await settled(writer)
    await serviceUp(ctx, teamWs, writer)
    expect(services.serviceLogs(ctx, alice, teamWs, writer, 0).lines.map((line) => line.text)).toContain("written")
    expect(await ask()).toEqual({ code: 0, out: "hello" })
  },
  360_000,
)

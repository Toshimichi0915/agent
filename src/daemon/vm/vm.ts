import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"
import type { Duplex } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"

import type { Config } from "../config.ts"
import { newId } from "../crypto.ts"
import { ApiError } from "../errors.ts"
import type { Egress } from "../net/http.ts"
import { NetStack } from "../net/stack.ts"
import { expandHome, type Paths } from "../paths.ts"
import { ExecChannel } from "./channel.ts"
import { imageProblem } from "./image.ts"

export type VmKind = "plan" | "execution" | "inspect" | "login" | "shell" | "web" | "check"
export type VmSpec = { kind: VmKind; share?: string; home?: string; egress?: Egress; signal?: AbortSignal }
export type VmHost = { config: Config; paths: Paths; workspacesRoot(): string }

const MACHINES: Partial<Record<NodeJS.Architecture, { binary: string; machine: string; console: string }>> = {
  x64: { binary: "qemu-system-x86_64", machine: "microvm,rtc=on", console: "ttyS0" },
  arm64: { binary: "qemu-system-aarch64", machine: "virt", console: "ttyAMA0" },
}
const INITRD_CLASH_MB = 2048
const SHARE_FLAGS: Record<VmKind, string[] | null> = {
  plan: ["--readonly", "--cache=auto"],
  execution: ["--cache=auto"],
  inspect: ["--readonly", "--cache=never"],
  login: null,
  shell: ["--cache=auto"],
  web: ["--cache=auto"],
  check: ["--cache=auto"],
}
const HAS_NETWORK: Record<VmKind, boolean> = { plan: false, execution: true, inspect: false, login: true, shell: true, web: true, check: true }
const SIDE_PORT: Partial<Record<VmKind, string>> = { login: "hortus.vnc", shell: "hortus.ssh", web: "hortus.web" }
const CONSOLE_TAIL_BYTES = 16 * 1024

const MIN_VIRTIOFSD = [1, 12]

export function hostProblems(host: VmHost): string[] {
  const arch = MACHINES[process.arch]
  if (!arch) return [`hortus can't run sandboxes on ${process.arch}.`]
  const problems: string[] = []
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK)
  } catch {
    problems.push("/dev/kvm is not usable by this user. Enable KVM and add the user to the kvm group.")
  }
  if (spawnSync(arch.binary, ["--version"], { stdio: "ignore" }).status !== 0) problems.push(`${arch.binary} is not installed.`)
  const version = /(\d+)\.(\d+)/.exec(spawnSync("virtiofsd", ["--version"], { encoding: "utf8" }).stdout ?? "")
  if (!version) problems.push("virtiofsd is not installed.")
  else if (Number(version[1]) < MIN_VIRTIOFSD[0]! || (Number(version[1]) === MIN_VIRTIOFSD[0] && Number(version[2]) < MIN_VIRTIOFSD[1]!)) {
    problems.push(`virtiofsd ${version[0]} is too old; ${MIN_VIRTIOFSD.join(".")} or newer is required.`)
  }
  for (const tool of ["truncate", "mke2fs"]) {
    if (spawnSync(tool, ["--version"], { stdio: "ignore" }).error) problems.push(`${tool} is not installed.`)
  }
  const image = imageProblem(expandHome(host.config.vm.image_dir, host.paths.home))
  if (image) problems.push(image)
  return problems
}

export function hostDiskLow(host: VmHost): boolean {
  return [host.workspacesRoot(), host.paths.vmRun].some((dir) => {
    const stats = statfsSync(dir)
    return stats.bavail * stats.bsize < host.config.workspaces.min_free_disk_mb * 1024 * 1024 || (stats.files > 0 && stats.ffree * 100 < stats.files)
  })
}

export class Vm {
  readonly id: string
  readonly kind: VmKind
  readonly exec: ExecChannel
  readonly vnc: Duplex | null
  readonly ssh: Duplex | null
  readonly web: Duplex | null
  readonly exited: Promise<void>
  private readonly processes: ChildProcess[]
  private readonly dir: string
  private readonly stack: NetStack | null
  private consoleTail = ""
  private destroyed = false

  constructor(id: string, kind: VmKind, dir: string, qemu: ChildProcess, helpers: ChildProcess[], exec: Duplex, stack: NetStack | null, side: Duplex | null) {
    this.id = id
    this.kind = kind
    this.dir = dir
    this.processes = [qemu, ...helpers]
    this.stack = stack
    this.vnc = kind === "login" ? side : null
    this.ssh = kind === "shell" ? side : null
    this.web = kind === "web" ? side : null
    side?.on("error", () => {})
    this.exec = new ExecChannel(exec, () => this.destroy())
    const collect = (chunk: Buffer) => (this.consoleTail = (this.consoleTail + chunk.toString("utf8")).slice(-CONSOLE_TAIL_BYTES))
    qemu.stdout?.on("data", collect)
    qemu.stderr?.on("data", collect)
    this.exited = new Promise((resolve) => {
      qemu.once("exit", () => resolve())
      qemu.once("error", (error) => {
        collect(Buffer.from(`${error.message}\n`))
        resolve()
      })
    })
    void this.exited.then(() => this.destroy())
  }

  get console(): string {
    return this.consoleTail
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.exec.close()
    this.stack?.close()
    for (const child of this.processes) child.kill("SIGKILL")
    rmSync(this.dir, { recursive: true, force: true })
  }
}

const recordPids = (dir: string, children: ChildProcess[]) => writeFileSync(join(dir, "pids"), children.map((child) => child.pid).join("\n"))

function waitFor(path: string, child: ChildProcess, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    let stderr = ""
    child.stderr?.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-4096)))
    const failed = () => {
      console.error(`hortusd: virtiofsd did not start${stderr.trim() ? `:\n${stderr.trim()}` : " (is virtiofsd 1.12 or newer installed?)"}`)
      return new ApiError(503, "vm_boot_failed", "Its file sharing (virtiofsd) could not start. Ask a System Admin to check the hortusd log.")
    }
    child.once("error", () => reject(failed()))
    const poll = () => {
      if (existsSync(path)) return resolve()
      if (child.exitCode !== null || Date.now() - started > timeoutMs) return reject(failed())
      setTimeout(poll, 10)
    }
    poll()
  })
}

export async function bootVm(host: VmHost, spec: VmSpec): Promise<Vm> {
  const { vm: config } = host.config
  const settings =
    spec.kind === "web"
      ? { ...config, cpus: config.web_cpus, mem_mb: config.web_mem_mb, scratch_mb: config.web_scratch_mb }
      : spec.kind === "check"
        ? { ...config, cpus: config.check_cpus, mem_mb: config.check_mem_mb, scratch_mb: config.check_scratch_mb }
        : config
  const memMb = settings.mem_mb === INITRD_CLASH_MB ? INITRD_CLASH_MB - 1 : settings.mem_mb
  const arch = MACHINES[process.arch]
  if (!arch) throw new ApiError(500, "unsupported_host", `hortus can't run sandboxes on ${process.arch}.`)
  const imageDir = expandHome(settings.image_dir, host.paths.home)
  const problem = imageProblem(imageDir)
  if (problem) throw new ApiError(503, "image_missing", problem)
  if (hostDiskLow(host)) throw new ApiError(507, "host_disk_low", "The server is low on disk space, so new sandboxes can't start.")

  const id = newId("vm")
  const dir = join(host.paths.vmRun, id)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const helpers: ChildProcess[] = []
  let qemu: ChildProcess | undefined
  const cancel = () => {
    for (const child of [...helpers, ...(qemu ? [qemu] : [])]) child.kill("SIGKILL")
  }
  spec.signal?.addEventListener("abort", cancel)
  try {
    if (spec.signal?.aborted) throw new ApiError(503, "vm_boot_cancelled", "Starting the sandbox was cancelled.")
    const scratch = join(dir, "scratch.ext4")
    execFileSync("truncate", ["-s", `${settings.scratch_mb}M`, scratch])
    execFileSync("mke2fs", ["-q", "-t", "ext4", "-O", "^has_journal", "-m", "0", "-E", "lazy_itable_init=1,nodiscard", scratch], { stdio: "ignore" })

    const args = [
      "-name",
      `hortus-${id}`,
      "-M",
      arch.machine,
      "-accel",
      "kvm",
      "-cpu",
      "host",
      "-smp",
      String(settings.cpus),
      "-m",
      String(memMb),
      "-sandbox",
      "on,obsolete=deny,elevateprivileges=deny,spawn=deny,resourcecontrol=deny",
      "-object",
      `memory-backend-memfd,id=mem,size=${memMb}M,share=on`,
      "-numa",
      "node,memdev=mem",
      "-nodefaults",
      "-no-user-config",
      "-display",
      "none",
      "-monitor",
      "none",
      "-serial",
      "stdio",
      "-no-reboot",
      "-kernel",
      join(imageDir, "vmlinuz"),
      "-initrd",
      join(imageDir, "initramfs.img"),
      "-append",
      `console=${arch.console} quiet panic=-1 hortus.kind=${spec.kind}`,
      "-drive",
      `id=root,file=${join(imageDir, "agent.ext4")},format=raw,if=none,readonly=on`,
      "-device",
      "virtio-blk-device,drive=root,serial=hortus-root",
      "-drive",
      `id=scratch,file=${scratch},format=raw,if=none,cache=unsafe,discard=unmap`,
      "-device",
      "virtio-blk-device,drive=scratch,serial=hortus-scratch",
      "-device",
      "virtio-serial-device",
      "-chardev",
      "socket,id=exec,fd=3",
      "-device",
      "virtserialport,chardev=exec,name=hortus.exec",
    ]

    const shareFlags = SHARE_FLAGS[spec.kind]
    if (shareFlags) {
      if (!spec.share) throw new Error(`${spec.kind} VMs need a shared directory`)
      if (spec.kind === "shell" && !spec.home) throw new Error("shell VMs need a home directory")
      const shares = [
        { tag: "hortusfs", socket: "fs.sock", dir: spec.share },
        ...(spec.home ? [{ tag: "hortushome", socket: "home.sock", dir: spec.home }] : []),
      ]
      const { uid, gid } = userInfo()
      for (const share of shares) {
        const socket = join(dir, share.socket)
        const virtiofsd = spawn(
          "virtiofsd",
          [
            `--socket-path=${socket}`,
            `--shared-dir=${share.dir}`,
            ...shareFlags,
            "--sandbox=namespace",
            "--killpriv-v2",
            `--translate-uid=squash-guest:0:${uid}:4294967295`,
            `--translate-uid=host:${uid}:1000:1`,
            `--translate-gid=squash-guest:0:${gid}:4294967295`,
            `--translate-gid=host:${gid}:1000:1`,
          ],
          { stdio: ["ignore", "ignore", "pipe"] },
        )
        helpers.push(virtiofsd)
        if (spec.signal?.aborted) cancel()
        recordPids(dir, helpers)
        await waitFor(socket, virtiofsd, 5000)
        args.push("-chardev", `socket,id=${share.tag},path=${socket}`, "-device", `vhost-user-fs-device,chardev=${share.tag},tag=${share.tag}`)
      }
    }
    if (HAS_NETWORK[spec.kind]) {
      if (!spec.egress) throw new Error(`${spec.kind} VMs need an egress policy`)
      args.push("-netdev", "stream,id=net,addr.type=fd,addr.str=4", "-device", "virtio-net-device,netdev=net,mac=52:54:00:12:34:56")
    }

    const sidePort = SIDE_PORT[spec.kind]
    if (sidePort) args.push("-chardev", "socket,id=side,fd=5", "-device", `virtserialport,chardev=side,name=${sidePort}`)

    qemu = spawn(arch.binary, args, { stdio: ["ignore", "pipe", "pipe", "pipe", HAS_NETWORK[spec.kind] ? "pipe" : "ignore", sidePort ? "pipe" : "ignore"] })
    if (spec.signal?.aborted) cancel()
    recordPids(dir, [qemu, ...helpers])
    const [, , , exec, net, side] = qemu.stdio as unknown as Duplex[]
    const stack = HAS_NETWORK[spec.kind] ? new NetStack(net!, spec.egress!) : null
    const vm = new Vm(id, spec.kind, dir, qemu, helpers, exec!, stack, side ?? null)
    const timeout = sleep(settings.boot_timeout_s * 1000, "timeout", { ref: false })
    const outcome = await Promise.race([
      vm.exec.ready.then(
        () => "ready" as const,
        (error: Error) => error,
      ),
      vm.exited.then(() => "exited" as const),
      timeout,
    ])
    if (outcome !== "ready") {
      vm.destroy()
      const detail = outcome instanceof Error ? outcome.message : outcome === "timeout" ? "It took too long to start." : "It stopped while starting."
      console.error(`hortusd: ${spec.kind} VM ${id} failed to boot (${outcome instanceof Error ? outcome.message : outcome})\n${vm.console}`)
      throw new ApiError(
        503,
        spec.signal?.aborted ? "vm_boot_cancelled" : "vm_boot_failed",
        spec.signal?.aborted ? "Starting the sandbox was cancelled." : detail,
      )
    }
    return vm
  } catch (error) {
    for (const child of helpers) child.kill("SIGKILL")
    rmSync(dir, { recursive: true, force: true })
    throw error
  } finally {
    spec.signal?.removeEventListener("abort", cancel)
  }
}

export function reapOrphans(paths: Paths): number {
  if (!existsSync(paths.vmRun)) return 0
  let killed = 0
  for (const id of readdirSync(paths.vmRun)) {
    const dir = join(paths.vmRun, id)
    let pids: number[]
    try {
      pids = readFileSync(join(dir, "pids"), "utf8")
        .split("\n")
        .map(Number)
        .filter((pid) => pid > 1)
    } catch {
      pids = []
    }
    for (const pid of pids) {
      try {
        if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(id)) continue
        process.kill(pid, "SIGKILL")
        killed++
      } catch {
        continue
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return killed
}

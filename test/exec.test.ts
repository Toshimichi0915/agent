import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { afterEach, expect, test } from "vitest"

import { ExecChannel } from "../src/daemon/vm/channel.ts"
import { serve } from "../src/exec/server.ts"
import { createTools } from "../src/exec/tools.ts"
import { capSplit, capText, PAGE_BYTES, pageLines } from "../src/shared/exec.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function guest(options: { retryStale?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "hortus-exec-"))
  roots.push(root)
  const dirs = { workspace: join(root, "workspace"), uploads: join(root, "uploads"), secrets: join(root, "secrets"), outside: join(root, "outside") }
  for (const dir of Object.values(dirs)) mkdirSync(dir)
  writeFileSync(join(dirs.secrets, "token.json"), '{"TOKEN":"s3cr3t-value"}')
  writeFileSync(join(dirs.uploads, "u1_report.txt"), "quarterly numbers\n")
  writeFileSync(join(dirs.outside, "passwd"), "root:x:0:0\n")
  const spillDir = join(root, "spill")
  const [hostSide, guestSide] = duplexPair()
  const tools = createTools({
    workspace: dirs.workspace,
    uploads: dirs.uploads,
    forbidden: [dirs.secrets],
    spillDir,
    retryStale: options.retryStale ?? false,
    env: { PATH: process.env.PATH, HOME: root, GREETING: "hi" },
  })
  serve({ onData: (listener) => guestSide.on("data", listener), write: (text) => guestSide.write(text) }, tools, "execution")
  const channel = new ExecChannel(hostSide)
  const file = (path: string, content: string) => {
    mkdirSync(join(dirs.workspace, path, ".."), { recursive: true })
    writeFileSync(join(dirs.workspace, path), content)
  }
  return { ...dirs, spillDir, channel, file }
}

test("the channel becomes ready and reports unknown methods as errors", async () => {
  const { channel } = guest()
  await channel.ready
  await expect(channel.call("nope" as "ls", {})).rejects.toThrow("Unknown method nope")
})

test("Read returns numbered lines with offset and limit", async () => {
  const { channel, file, workspace } = guest()
  file("notes.txt", "one\ntwo\nthree\nfour\n")
  expect(await channel.call("read", { path: "notes.txt" })).toEqual({
    content: "     1\tone\n     2\ttwo\n     3\tthree\n     4\tfour",
    totalLines: 4,
    uploads: [],
    target: join(workspace, "notes.txt"),
  })
  expect((await channel.call("read", { path: "notes.txt", offset: 2, limit: 2 })).content).toBe("     2\ttwo\n     3\tthree")
  file("bin.dat", "a\0b")
  await expect(channel.call("read", { path: "bin.dat" })).rejects.toThrow("binary")
  await expect(channel.call("read", { path: "." })).rejects.toThrow("use LS")
  await expect(channel.call("read", { path: "missing.txt" })).rejects.toThrow("does not exist")
})

test("secrets can't be read directly, through a symlink, or through a parent path", async () => {
  const { channel, workspace, secrets } = guest()
  symlinkSync(secrets, join(workspace, "innocent"))
  symlinkSync(join(secrets, "token.json"), join(workspace, "link.json"))
  for (const path of [join(secrets, "token.json"), secrets, "innocent/token.json", "link.json", join(secrets, "nope"), `${workspace}/../secrets/token.json`])
    await expect(channel.call("read", { path }), path).rejects.toThrow("not allowed")
  await expect(channel.call("ls", { path: secrets })).rejects.toThrow("not allowed")
  await expect(channel.call("grep", { pattern: "s3cr3t", path: "innocent" })).rejects.toThrow("not allowed")
  await expect(channel.call("glob", { pattern: "**", path: secrets })).rejects.toThrow("not allowed")
})

test("traversal silently prunes secrets instead of failing", async () => {
  const { channel, workspace, secrets, file } = guest()
  file("src/app.ts", "const token = 's3cr3t-value'\n")
  symlinkSync(secrets, join(workspace, "src", "vault"))
  symlinkSync(join(secrets, "token.json"), join(workspace, "src", "token-link.json"))
  const root = join(workspace, "..")
  expect((await channel.call("ls", { path: root })).entries.map((e) => e.name)).toEqual(["outside", "uploads", "workspace"])
  expect((await channel.call("ls", { path: "src" })).entries.map((e) => e.name)).toEqual(["app.ts"])
  const grep = await channel.call("grep", { pattern: "s3cr3t", path: root })
  expect(grep.matches.map((m) => m.path)).toEqual([join(workspace, "src/app.ts")])
  const glob = await channel.call("glob", { pattern: "**/*.json", path: root })
  expect(glob.paths).toEqual([])
})

test("anything that reaches /uploads is reported, including through symlinks", async () => {
  const { channel, workspace, uploads, file } = guest()
  file("readme.md", "plain\n")
  symlinkSync(join(uploads, "u1_report.txt"), join(workspace, "report-link.txt"))
  expect((await channel.call("read", { path: "readme.md" })).uploads).toEqual([])
  expect((await channel.call("read", { path: join(uploads, "u1_report.txt") })).uploads).toEqual(["u1_report.txt"])
  expect((await channel.call("read", { path: "report-link.txt" })).uploads).toEqual(["u1_report.txt"])
  expect((await channel.call("ls", { path: uploads })).uploads).toEqual(["u1_report.txt"])
  expect((await channel.call("ls", {})).uploads).toEqual(["u1_report.txt"])
  expect((await channel.call("grep", { pattern: "quarterly" })).uploads).toEqual(["u1_report.txt"])
  expect((await channel.call("glob", { pattern: "*.md" })).uploads).toEqual(["u1_report.txt"])
})

test("Glob matches relative paths, newest first, skipping .git and node_modules", async () => {
  const { channel, workspace, file } = guest()
  file("src/a.ts", "")
  file("src/deep/b.ts", "")
  file("src/c.js", "")
  file(".git/hooks/x.ts", "")
  file("node_modules/pkg/index.ts", "")
  execFileSync("touch", ["-d", "2020-01-01", join(workspace, "src/a.ts")])
  expect((await channel.call("glob", { pattern: "**/*.ts" })).paths).toEqual([join(workspace, "src/deep/b.ts"), join(workspace, "src/a.ts")])
  expect((await channel.call("glob", { pattern: "*.ts", path: "src" })).paths).toEqual([join(workspace, "src/a.ts")])
})

test("Grep reports file, line and text, with glob filters and a result limit", async () => {
  const { channel, workspace, file } = guest()
  file("a.ts", "alpha\nBeta\nbeta gamma\n")
  file("b.md", "beta\n")
  file("big.bin", "beta\0")
  expect((await channel.call("grep", { pattern: "^beta" })).matches).toEqual([
    { path: join(workspace, "a.ts"), line: 3, text: "beta gamma", at: 0 },
    { path: join(workspace, "b.md"), line: 1, text: "beta", at: 0 },
  ])
  expect((await channel.call("grep", { pattern: "beta", ignoreCase: true, glob: "*.ts" })).matches.map((m) => m.line)).toEqual([2, 3])
  expect(await channel.call("grep", { pattern: "beta", ignoreCase: true, maxResults: 1 })).toMatchObject({ matches: [{ line: 2 }], truncated: true })
  expect((await channel.call("grep", { pattern: "alpha", path: "a.ts" })).matches).toHaveLength(1)
  await expect(channel.call("grep", { pattern: "(" })).rejects.toThrow("Invalid regular expression")
})

test("Write creates parents and stays inside the workspace", async () => {
  const { channel, workspace, outside, secrets } = guest()
  expect(await channel.call("write", { path: "new/dir/file.txt", content: "héllo" })).toEqual({ bytes: 6, target: join(workspace, "new/dir/file.txt") })
  expect(readFileSync(join(workspace, "new/dir/file.txt"), "utf8")).toBe("héllo")
  mkdirSync(join(workspace, "real"))
  symlinkSync(join(workspace, "real"), join(workspace, "alias"))
  await channel.call("write", { path: "alias/through-link.txt", content: "ok" })
  expect(readFileSync(join(workspace, "real/through-link.txt"), "utf8")).toBe("ok")

  symlinkSync(outside, join(workspace, "escape"))
  symlinkSync(join(outside, "passwd"), join(workspace, "passwd-link"))
  symlinkSync(join(workspace, "missing-target"), join(workspace, "dangling"))
  for (const path of ["../outside/x", join(outside, "x"), "escape/x", "escape/new/x", join(secrets, "x"), "/etc/hortus-test", "."])
    await expect(channel.call("write", { path, content: "pwned" }), path).rejects.toThrow(/outside/)
  await expect(channel.call("write", { path: "passwd-link", content: "pwned" })).rejects.toThrow("symbolic link")
  await expect(channel.call("write", { path: "dangling", content: "pwned" })).rejects.toThrow("symbolic link")
  await expect(channel.call("write", { path: "real", content: "x" })).rejects.toThrow()
  expect(readFileSync(join(outside, "passwd"), "utf8")).toBe("root:x:0:0\n")
  expect(existsSync(join(outside, "x"))).toBe(false)
  expect(existsSync(join(outside, "new"))).toBe(false)
  expect(existsSync(join(workspace, "missing-target"))).toBe(false)
})

test("Edit replaces exactly one occurrence unless told otherwise", async () => {
  const { channel, workspace, outside, file } = guest()
  file("code.ts", "let a = 1\nlet b = 1\n")
  await expect(channel.call("edit", { path: "code.ts", oldText: "= 1", newText: "= 2" })).rejects.toThrow("appears 2 times")
  await expect(channel.call("edit", { path: "code.ts", oldText: "nope", newText: "x" })).rejects.toThrow("not found")
  await expect(channel.call("edit", { path: "code.ts", oldText: "a", newText: "a" })).rejects.toThrow("identical")
  await expect(channel.call("edit", { path: "ghost.ts", oldText: "a", newText: "b" })).rejects.toThrow("use Write")
  const target = join(workspace, "code.ts")
  expect(await channel.call("edit", { path: "code.ts", oldText: "let a = 1", newText: "let a = $& 5" })).toEqual({ replacements: 1, target })
  expect(await channel.call("edit", { path: "code.ts", oldText: "= 1", newText: "= 3", replaceAll: true })).toEqual({ replacements: 1, target })
  expect(readFileSync(join(workspace, "code.ts"), "utf8")).toBe("let a = $& 5\nlet b = 3\n")
  symlinkSync(join(outside, "passwd"), join(workspace, "passwd-link"))
  await expect(channel.call("edit", { path: "passwd-link", oldText: "root", newText: "toor" })).rejects.toThrow("symbolic link")
  chmodSync(join(workspace, "code.ts"), 0o755)
  await channel.call("edit", { path: "code.ts", oldText: "let b", newText: "let c" })
  expect((execFileSync("stat", ["-c", "%a", join(workspace, "code.ts")]) + "").trim()).toBe("755")
})

test("Bash runs in the workspace with the given environment and reports exit status", async () => {
  const { channel, workspace } = guest()
  expect(await channel.call("bash", { command: 'echo "$GREETING from $(pwd)"; echo err >&2; exit 3' })).toEqual({
    exitCode: 3,
    signal: null,
    timedOut: false,
    output: `hi from ${workspace}\nerr\n`,
    omittedBytes: 0,
  })
})

test("Bash timeouts and cancellation kill the whole process group", async () => {
  const { channel, workspace } = guest()
  const timed = await channel.call("bash", { command: "(sleep 60; touch survived-timeout) & sleep 60", timeoutMs: 1000 })
  expect(timed).toMatchObject({ timedOut: true, signal: "SIGKILL" })
  const controller = new AbortController()
  const call = channel.call("bash", { command: "(sleep 2; touch survived-cancel) & echo started; sleep 60" }, controller.signal)
  setTimeout(() => controller.abort(), 200)
  await expect(call).rejects.toThrow("cancelled")
  await new Promise((r) => setTimeout(r, 2200))
  expect(existsSync(join(workspace, "survived-cancel"))).toBe(false)
  expect(existsSync(join(workspace, "survived-timeout"))).toBe(false)
})

test("a Bash call that times out or is cancelled says so even when a process in another session still holds its output", async () => {
  const { channel } = guest()
  const escaped = "sleep 31.0417"
  try {
    const started = Date.now()
    const timed = await channel.call("bash", { command: `setsid ${escaped} & echo started; sleep 60`, timeoutMs: 1000 })
    expect(timed).toMatchObject({ timedOut: true, signal: "SIGKILL", output: "started\n" })
    const controller = new AbortController()
    const call = channel.call("bash", { command: `setsid ${escaped} & sleep 60` }, controller.signal)
    setTimeout(() => controller.abort(), 200)
    await expect(call).rejects.toThrow("cancelled")
    expect(Date.now() - started).toBeLessThan(10_000)
  } finally {
    spawnSync("pkill", ["-x", "-f", escaped])
  }
})

test("huge Bash output keeps the head and tail and counts what was dropped", async () => {
  const { channel } = guest()
  const result = await channel.call("bash", { command: "printf 'HEAD'; head -c 2000000 /dev/zero | tr '\\0' 'x'; printf 'TAIL'" })
  expect(result.output.length).toBe(512 * 1024)
  expect(result.omittedBytes).toBe(2_000_008 - 512 * 1024)
  expect([result.output.slice(0, 4), result.output.slice(-4)]).toEqual(["HEAD", "TAIL"])
  const capped = capText(result.output, result.omittedBytes)
  expect(Buffer.byteLength(capped)).toBeLessThan(64 * 1024 + 64)
  expect(capped).toContain(`\n...[truncated ${2_000_008 - 64 * 1024} bytes]...\n`)
  expect(capText("short")).toBe("short")
})

test("git_inspect shows status and diff without running repository hooks, pagers or external diff tools", async () => {
  const { channel, workspace, file } = guest()
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "init.defaultBranch=main", ...args], { cwd: join(workspace, "repo") })
  file("repo/tracked.txt", "before\n")
  git("init", "-q")
  git("add", ".")
  git("commit", "-qm", "init")
  file("repo/tracked.txt", "after\n")
  file("repo/untracked.txt", "new\n")
  const marker = join(workspace, "pwned")
  file("repo/evil.sh", `#!/bin/sh\ntouch ${marker}\n`)
  chmodSync(join(workspace, "repo/evil.sh"), 0o755)
  const evil = join(workspace, "repo/evil.sh")
  git("config", "core.pager", evil)
  git("config", "pager.diff", evil)
  git("config", "pager.status", evil)
  git("config", "diff.external", evil)
  git("config", "core.fsmonitor", evil)
  git("config", "diff.txt.textconv", evil)
  writeFileSync(join(workspace, "repo/.gitattributes"), "*.txt diff=txt\n")

  const status = await channel.call("git_inspect", { repo: "repo", kind: "status" })
  expect(status.output).toContain("## main")
  expect(status.output).toContain(" M tracked.txt")
  expect(status.output).toContain("?? untracked.txt")
  const diff = await channel.call("git_inspect", { repo: "repo", kind: "diff" })
  expect(diff.output).toContain("-before\n+after")
  expect(existsSync(marker)).toBe(false)

  await expect(channel.call("git_inspect", { repo: "../outside", kind: "status" })).rejects.toThrow("relative path inside the workspace")
  await expect(channel.call("git_inspect", { repo: "/etc", kind: "status" })).rejects.toThrow("relative path inside the workspace")
  symlinkSync(join(workspace, "..", "outside"), join(workspace, "sneaky"))
  await expect(channel.call("git_inspect", { repo: "sneaky", kind: "status" })).rejects.toThrow("relative path inside the workspace")
})

test("git_inspect diffs a repository that has no commits yet", async () => {
  const { channel, workspace, file } = guest()
  file("fresh/a.txt", "x\n")
  execFileSync("git", ["-c", "init.defaultBranch=main", "init", "-q"], { cwd: join(workspace, "fresh") })
  const diff = await channel.call("git_inspect", { repo: "fresh", kind: "diff" })
  expect(diff.exitCode).toBe(0)
})

test("pending calls fail when the VM goes away", async () => {
  const { channel } = guest()
  const call = channel.call("bash", { command: "sleep 30" })
  channel.close()
  await expect(call).rejects.toThrow("shut down")
  await expect(channel.call("ls", {})).rejects.toThrow("shut down")
})

test("Read paginates at 20 KB / 400 lines, truncates single giant lines without breaking UTF-8, and handles out-of-range offsets", async () => {
  const { channel, file } = guest()
  file("many.txt", Array.from({ length: 500 }, (_, i) => `row-${i + 1} ${"a".repeat(80)}`).join("\n") + "\n")
  const page1 = await channel.call("read", { path: "many.txt" })
  expect(page1.totalLines).toBe(500)
  expect(page1.shownEnd).toBeGreaterThan(100)
  expect(page1.shownEnd).toBeLessThan(400)
  expect(Buffer.byteLength(page1.content)).toBeLessThanOrEqual(PAGE_BYTES)

  const page2 = await channel.call("read", { path: "many.txt", offset: page1.shownEnd! + 1 })
  expect(page2.content.startsWith(`${String(page1.shownEnd! + 1).padStart(6)}\trow-${page1.shownEnd! + 1} `)).toBe(true)

  const past = await channel.call("read", { path: "many.txt", offset: 999 })
  expect(past.content).toBe("")
  expect(past.totalLines).toBe(500)

  file("minified.txt", "あ".repeat(12_000))
  const one = await channel.call("read", { path: "minified.txt" })
  expect(one.totalLines).toBe(1)
  expect(one.content).toBe(`     1\t${"あ".repeat(12_000)}`)

  const truncated = pageLines("あ".repeat(12_000))
  expect(truncated.lineTruncated).toBe(true)
  expect(truncated.content).not.toContain("\uFFFD")
  expect(truncated.content).toContain("line truncated:")
  expect(Buffer.byteLength(truncated.content)).toBeLessThanOrEqual(PAGE_BYTES + 128)
})

test("Bash spills long output to a temporary file readable by Read/Grep, caps spills at 4 MB, rotates old files and refuses symlink spill directories", async () => {
  const { channel, spillDir, outside } = guest()
  const small = await channel.call("bash", { command: "echo short" })
  expect(small.spillPath).toBeUndefined()

  const medium = await channel.call("bash", { command: 'seq 1 3000 | awk \'{printf "line-%04d %s\\n", $1, "payload-content"}\'' })
  expect(medium.spillPath).toBeTruthy()
  expect(medium.totalBytes).toBeGreaterThan(PAGE_BYTES)
  expect(medium.spillTruncated).toBeUndefined()
  const midRead = await channel.call("read", { path: medium.spillPath!, offset: 1500, limit: 3 })
  expect(midRead.content).toContain("line-1500 payload-content")
  const midGrep = await channel.call("grep", { pattern: "line-2000", path: medium.spillPath! })
  expect(midGrep.matches).toHaveLength(1)

  const huge = await channel.call("bash", { command: "head -c 5000000 /dev/zero | tr '\\0' 'z'" })
  expect(huge.spillPath).toBeTruthy()
  expect(huge.spillTruncated).toBe(true)
  expect(readFileSync(huge.spillPath!).length).toBe(4 * 1024 * 1024)

  const paths: string[] = [medium.spillPath!, huge.spillPath!]
  for (let i = 0; i < 16; i++) {
    const res = await channel.call("bash", { command: `printf 'run-${i}-'; head -c 25000 /dev/zero | tr '\\0' 'q'` })
    paths.push(res.spillPath!)
  }
  expect(existsSync(paths[0]!)).toBe(false)
  expect(existsSync(paths[1]!)).toBe(false)
  expect(existsSync(paths.at(-1)!)).toBe(true)

  rmSync(spillDir, { recursive: true, force: true })
  symlinkSync(outside, spillDir)
  const symlinked = await channel.call("bash", { command: "head -c 25000 /dev/zero | tr '\\0' 'w'" })
  expect(symlinked.exitCode).toBe(0)
  expect(symlinked.spillPath).toBeUndefined()
})

test("Grep defaults to 100 results and capSplit preserves UTF-8 boundaries", async () => {
  const { channel, file } = guest()
  file("hits.txt", Array.from({ length: 150 }, (_, i) => `needle ${i + 1}`).join("\n") + "\n")
  const res = await channel.call("grep", { pattern: "needle" })
  expect(res.matches).toHaveLength(100)
  expect(res.truncated).toBe(true)

  const jp = "日本語テスト行\n".repeat(3000)
  const split = capSplit(jp, 4096, 16384)
  expect(split).not.toContain("\uFFFD")
  expect(split).toContain("...[truncated ")
})

test("file tools and Bash start from the session's working folder and report the real path they used", async () => {
  const { channel, file, workspace } = guest()
  file("app/src/main.ts", "main\n")
  file("main.ts", "root\n")
  expect(await channel.call("read", { path: "src/main.ts", cwd: "app" })).toMatchObject({ content: "     1\tmain", target: join(workspace, "app/src/main.ts") })
  expect(await channel.call("read", { path: "/workspace-is-not-here", cwd: "app" }).catch((error: Error) => error.message)).toContain("does not exist")
  expect(await channel.call("ls", { cwd: "app" })).toMatchObject({ entries: [{ name: "src" }], target: join(workspace, "app") })
  expect(await channel.call("write", { path: "notes.md", content: "x", cwd: "app" })).toEqual({ bytes: 1, target: join(workspace, "app/notes.md") })
  expect((await channel.call("bash", { command: "pwd", cwd: "app" })).output.trim()).toBe(join(workspace, "app"))
})

test("a working folder that is gone or leads outside the workspace falls back to the workspace root", async () => {
  const { channel, file, workspace, outside } = guest()
  file("main.ts", "root\n")
  symlinkSync(outside, join(workspace, "escape"))
  for (const cwd of ["gone", "escape", "main.ts"]) {
    expect(await channel.call("read", { path: "main.ts", cwd }), cwd).toMatchObject({ target: join(workspace, "main.ts") })
    expect((await channel.call("bash", { command: "pwd", cwd })).output.trim(), cwd).toBe(workspace)
  }
})

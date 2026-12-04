import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, rmdirSync, unlinkSync } from "node:fs"
import { basename, dirname } from "node:path"

export const O_PATH = 0o10000000
export const MAX_LISTED = 5000
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const READ_BATCH = 1024
const MIN_ENTRY_BYTES = 4096

type Name = string | Buffer

export const childPath = (dirFd: number, name: Name) => (typeof name === "string" ? `/proc/self/fd/${dirFd}/${name}` : Buffer.concat([Buffer.from(`/proc/self/fd/${dirFd}/`), name]))

export function* namesIn(dirFd: number): Generator<Buffer> {
  const dir = opendirSync(`/proc/self/fd/${dirFd}`, { encoding: "buffer" as BufferEncoding, bufferSize: READ_BATCH })
  try {
    for (let entry = dir.readSync(); entry; entry = dir.readSync()) yield entry.name as unknown as Buffer
  } finally {
    dir.closeSync()
  }
}

function openChildDir(dirFd: number, name: Name): number {
  try {
    return openSync(childPath(dirFd, name), DIR_FLAGS)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EACCES") throw e
    const pathFd = openSync(childPath(dirFd, name), O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      chmodSync(`/proc/self/fd/${pathFd}`, fstatSync(pathFd).mode | 0o700)
    } finally {
      closeSync(pathFd)
    }
    return openSync(childPath(dirFd, name), DIR_FLAGS)
  }
}

type Visitor = {
  read: (dirFd: number) => Iterable<Buffer>
  visit: (dirFd: number, name: Buffer) => boolean
  open: (dirFd: number, name: Buffer) => number | undefined
  leave?: (parentFd: number, name: Buffer) => void
}

const identity = (fd: number) => {
  const stat = fstatSync(fd, { bigint: true })
  return `${stat.dev}:${stat.ino}`
}

const changed = () => Object.assign(new Error("The folder changed while it was being read."), { code: "ENOTEMPTY" })

function openParent(fd: number): number {
  try {
    return openSync(childPath(fd, ".."), DIR_FLAGS)
  } catch {
    throw changed()
  }
}

function* folders(fd: number, visitor: Visitor): Generator<void, string[]> {
  const found: string[] = []
  for (const name of visitor.read(fd)) {
    yield
    if (visitor.visit(fd, name)) found.push(name.toString("latin1"))
  }
  return found
}

function* walk(rootFd: number, visitor: Visitor): Generator<void> {
  const ancestors: { identity: string; pending: string[]; name: string }[] = []
  let fd = rootFd
  try {
    let pending = yield* folders(fd, visitor)
    for (;;) {
      yield
      const name = pending.pop()
      if (name !== undefined) {
        const child = visitor.open(fd, Buffer.from(name, "latin1"))
        if (child === undefined) continue
        ancestors.push({ identity: identity(fd), pending, name })
        if (fd !== rootFd) closeSync(fd)
        fd = child
        pending = yield* folders(fd, visitor)
        continue
      }
      const parent = ancestors.pop()
      if (!parent) return
      const parentFd = ancestors.length ? openParent(fd) : rootFd
      closeSync(fd)
      fd = parentFd
      if (identity(fd) !== parent.identity) throw changed()
      visitor.leave?.(fd, Buffer.from(parent.name, "latin1"))
      pending = parent.pending
    }
  } finally {
    if (fd !== rootFd) closeSync(fd)
  }
}

function makeWritable(dirFd: number): void {
  const mode = fstatSync(dirFd).mode
  if ((mode & 0o700) !== 0o700) fchmodSync(dirFd, mode | 0o700)
}

const GONE = ["ENOENT", "ENOTDIR"]

function unlessGone<T>(action: () => T): T | undefined {
  try {
    return action()
  } catch (e) {
    if (!GONE.includes((e as NodeJS.ErrnoException).code ?? "")) throw e
    return undefined
  }
}

export const emptyDir = (dirFd: number) =>
  walk(dirFd, {
    read: (fd) => (makeWritable(fd), namesIn(fd)),
    visit: (fd, name) =>
      unlessGone(() => {
        if (lstatSync(childPath(fd, name)).isDirectory()) return true
        unlinkSync(childPath(fd, name))
        return false
      }) ?? false,
    open: (fd, name) => unlessGone(() => openChildDir(fd, name)),
    leave: (fd, name) => unlessGone(() => rmdirSync(childPath(fd, name))),
  })

export function* removeEntry(dirFd: number, name: Name): Generator<void> {
  makeWritable(dirFd)
  if (!lstatSync(childPath(dirFd, name)).isDirectory()) return unlinkSync(childPath(dirFd, name))
  const fd = openChildDir(dirFd, name)
  try {
    yield* emptyDir(fd)
  } finally {
    closeSync(fd)
  }
  unlessGone(() => rmdirSync(childPath(dirFd, name)))
}

export function* measure(root: string, total: { bytes: number }): Generator<void> {
  let rootFd: number
  try {
    rootFd = openDir(root)
  } catch {
    return
  }
  const attempt = <T>(read: () => T, fallback: T) => {
    try {
      return read()
    } catch {
      return fallback
    }
  }
  try {
    yield* walk(rootFd, {
      read: function* (fd) {
        try {
          yield* namesIn(fd)
        } catch {
          return
        }
      },
      visit: (fd, name) =>
        attempt(() => {
          const stat = lstatSync(childPath(fd, name))
          total.bytes += Math.max(stat.blocks * 512, MIN_ENTRY_BYTES)
          return stat.isDirectory()
        }, false),
      open: (fd, name) => attempt(() => openSync(childPath(fd, name), DIR_FLAGS), undefined),
    })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e
  } finally {
    closeSync(rootFd)
  }
}

const SLICE_MS = 8

export function now(steps: Generator<void>): void {
  while (!steps.next().done);
}

export async function paced(steps: Generator<void>): Promise<void> {
  let sliceEnd = performance.now() + SLICE_MS
  while (!steps.next().done) {
    if (performance.now() < sliceEnd) continue
    await new Promise((resolve) => setImmediate(resolve))
    sliceEnd = performance.now() + SLICE_MS
  }
}

export function openDir(path: string): number {
  return openSync(path, DIR_FLAGS)
}

export function ensureDir(dirFd: number, name: string): number {
  for (let replaced = false; ; replaced = true) {
    try {
      mkdirSync(childPath(dirFd, name), { mode: 0o700 })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e
    }
    try {
      return openChildDir(dirFd, name)
    } catch (e) {
      if (replaced || !["ELOOP", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e
      unlinkSync(childPath(dirFd, name))
    }
  }
}

export function validParts(path: string): string[] | null {
  const parts = path.split("/").filter((part) => part !== "")
  return parts.some((part) => part === "." || part === ".." || part.includes("\0")) ? null : parts
}

export function present(path: Name): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

export function storedName(dirFd: number, shown: string): Name {
  if (!shown.includes("\uFFFD") || present(childPath(dirFd, shown))) return shown
  let seen = 0
  for (const name of namesIn(dirFd)) {
    if (name.toString() === shown) return name
    if (++seen > MAX_LISTED) break
  }
  return shown
}

export function openBeneath(root: string, parts: string[], flags: number): number {
  let fd = openDir(root)
  try {
    parts.forEach((part, i) => {
      const next = openSync(childPath(fd, storedName(fd, part)), i === parts.length - 1 ? flags | constants.O_NOFOLLOW | constants.O_NONBLOCK : DIR_FLAGS)
      closeSync(fd)
      fd = next
    })
    return fd
  } catch (e) {
    closeSync(fd)
    throw e
  }
}

export function* emptyTree(root: string): Generator<void> {
  const parent = openSync(dirname(root), constants.O_RDONLY | constants.O_DIRECTORY)
  let fd: number
  try {
    fd = openChildDir(parent, basename(root))
  } finally {
    closeSync(parent)
  }
  try {
    yield* emptyDir(fd)
  } finally {
    closeSync(fd)
  }
}

export function* removeTree(root: string): Generator<void> {
  try {
    yield* emptyTree(root)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(root)) return
    throw e
  }
  rmdirSync(root)
}

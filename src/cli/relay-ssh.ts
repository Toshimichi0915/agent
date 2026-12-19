import { closeSync } from "node:fs"
import type { TLSSocket } from "node:tls"

import { resolvePaths } from "../daemon/paths.ts"
import { DialError, dialRelay, readCaBundle } from "../daemon/relay/dial.ts"
import { hostName } from "../daemon/relay/grammar.ts"

const CONNECT_MS = 15_000

const EXPLAINED: Record<string, string> = {
  ERR_SSL_TLSV1_UNRECOGNIZED_NAME: "isn't a name that this relay serves. Check it. If it is right, relay use may be turned off on that server.",
  ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL: "doesn't accept SSH through the relay. A System Admin can turn it on in that server's relay settings.",
  ERR_SSL_TLSV1_ALERT_INTERNAL_ERROR: "can't be reached at the moment, because that server isn't connected to its relay or is busy. Try again in a minute.",
}

async function dial(host: string, port: number, ca: string | undefined): Promise<TLSSocket> {
  const late = new AbortController()
  const timer = setTimeout(() => late.abort(new Error(`${host}:${port} didn't answer within ${CONNECT_MS / 1000} seconds.`)), CONNECT_MS)
  try {
    return await dialRelay({
      host,
      port,
      alpn: "hortus-ssh/1",
      ca: readCaBundle(ca ?? null, resolvePaths().home),
      pin: null,
      signal: late.signal,
      from: "command",
    })
  } catch (error) {
    const reason = error instanceof DialError && EXPLAINED[error.code ?? ""]
    throw reason ? new Error(`${host} ${reason}`, { cause: error }) : error
  } finally {
    clearTimeout(timer)
  }
}

export async function pipeSsh(host: string, port: number, ca: string | undefined): Promise<void> {
  if (!hostName.safeParse(host).success) {
    throw new Error(
      `"${host}" isn't a host name. Give only the name, such as hortus.example.net, without https:// and without a port. --port sets another port.`,
    )
  }
  const socket = await dial(host, port, ca)
  socket.allowHalfOpen = true
  const { stdin, stdout } = process
  let hasEnded = false
  const closed = new Promise<void>((resolve, reject) => {
    socket.once("end", () => (hasEnded = true))
    socket.once("error", (error: NodeJS.ErrnoException) => {
      if (!hasEnded) reject(new Error(`The connection to ${host} was lost (${error.code ?? error.message}).`))
    })
    socket.once("close", () => (hasEnded ? resolve() : reject(new Error(`The connection to ${host} was lost.`))))
  })
  const written = new Promise<void>((resolve, reject) => {
    stdout.once("error", reject)
    socket.once("end", () =>
      stdout.write("", () => {
        closeSync(stdout.fd)
        resolve()
      }),
    )
  })
  stdin.pipe(socket)
  socket.pipe(stdout)
  await Promise.all([closed, written])
  stdin.destroy()
}

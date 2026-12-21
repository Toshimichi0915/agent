import { X509Certificate } from "node:crypto"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import { isIP, type Socket } from "node:net"
import { unescape } from "node:querystring"
import { connect, getCACertificates, type TLSSocket } from "node:tls"
import { getProxyForUrl } from "proxy-from-env"

import { sha256hex } from "../crypto.ts"
import { expandHome } from "../paths.ts"

const DNS_FAILURES = ["ENOTFOUND", "EAI_AGAIN", "EAI_NODATA"]
const NO_TLS_1_3 = ["ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION", "ERR_SSL_UNSUPPORTED_PROTOCOL"]

export const PIN_MISMATCH = "pin_mismatch"

export class DialError extends Error {
  readonly kind: "refused" | "certificate"
  readonly code: string | null

  constructor(kind: "refused" | "certificate", message: string, code: string | null = null) {
    super(message)
    this.kind = kind
    this.code = code
  }
}

const WORDS = { hortusd: { here: "this server", ca: "relay.ca_bundle" }, command: { here: "this computer", ca: "--ca" } }
type Dialer = keyof typeof WORDS
export type Target = { host: string; port: number; alpn: string; ca: string[] | null; pin: string | null; signal: AbortSignal; from: Dialer }

export const trustedRoots = () => [getCACertificates("system"), getCACertificates("bundled")].find((roots) => roots.length > 0) ?? []
export const keyPin = (socket: TLSSocket) => sha256hex(socket.getPeerX509Certificate()!.publicKey.export({ type: "spki", format: "der" }))
const reason = (error: NodeJS.ErrnoException) => error.code ?? error.message

export const certificatesIn = (pem: string): X509Certificate[] =>
  (pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []).map((certificate) => new X509Certificate(certificate))

export function readCaBundle(setting: string | null, home: string): string[] | null {
  if (!setting) return null
  const path = expandHome(setting, home)
  try {
    const certificates = certificatesIn(readFileSync(path, "utf8"))
    if (certificates.length === 0) throw new Error("it holds no certificate in PEM form")
    return certificates.map(String)
  } catch (error) {
    throw new DialError("certificate", `The CA certificates in ${path} can't be used: ${(error as Error).message}.`)
  }
}

export async function dialRelay({ host, port, alpn, ca, pin, signal, from }: Target): Promise<TLSSocket> {
  signal.throwIfAborted()
  const at = `${host}:${port}`
  const proxy = getProxyForUrl(`https://${at}`)
  const through = proxy ? await connectThrough(proxy, at, signal) : undefined
  const socket = connect({ host, port, socket: through, servername: host, ca: ca ?? trustedRoots(), minVersion: "TLSv1.3", ALPNProtocols: [alpn] })
  try {
    await once(socket, "secureConnect", { signal })
    if (pin && keyPin(socket) !== pin) {
      throw new DialError(
        "certificate",
        `${at} has a valid certificate, but not with the pinned key (relay.spki_pin or --spki-pin). Its key was replaced, or something is intercepting the connection.`,
        PIN_MISMATCH,
      )
    }
    if (socket.alpnProtocol !== alpn) throw new DialError("refused", `${at} isn't a hortus Relay (it doesn't offer ${alpn}). Check the address.`)
    socket.setNoDelay(true)
    return socket
  } catch (error) {
    socket.on("error", () => {})
    socket.destroy()
    if (signal.aborted) throw signal.reason
    throw error instanceof DialError ? error : explain(error as NodeJS.ErrnoException, socket, at, WORDS[from])
  }
}

function explain(error: NodeJS.ErrnoException, socket: TLSSocket, at: string, { here, ca }: (typeof WORDS)[Dialer]): DialError {
  const code = error.code ?? ""
  if (socket.authorizationError) {
    return new DialError(
      "certificate",
      `The certificate of ${at} can't be trusted: ${error.message}. If it comes from a private certificate authority, hortus needs that authority's certificate (${ca}). Otherwise something may be intercepting the connection.`,
    )
  }
  if (DNS_FAILURES.includes(code)) return new DialError("refused", `The address of ${at} wasn't found in DNS (${code}). Check the name and ${here}'s DNS.`)
  if (NO_TLS_1_3.includes(code)) return new DialError("refused", `${at} doesn't support TLS 1.3, which hortus requires. Check the address.`)
  if (code.startsWith("ERR_SSL_") || code === "EPROTO")
    return new DialError("refused", `No secure connection to ${at} could be set up (${code}). Check the address.`, code)
  return new DialError("refused", `${at} can't be reached (${reason(error)}). Check the address, and that ${here}'s firewall lets it connect.`)
}

export function connectThrough(proxy: string, target: string, signal: AbortSignal): Promise<Socket> {
  const url = URL.parse(proxy)
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    throw new DialError("refused", "The HTTPS_PROXY environment variable must hold an http:// or https:// address.")
  }
  const { request } = url.protocol === "https:" ? https : http
  const host = url.hostname.replace(/^\[|\]$/g, "")
  const credentials = Buffer.from(`${unescape(url.username)}:${unescape(url.password)}`).toString("base64")
  return new Promise<Socket>((resolve, reject) => {
    const connecting = request({
      host,
      servername: isIP(host) ? "" : host,
      port: url.port || undefined,
      method: "CONNECT",
      path: target,
      headers: { Host: target, ...(url.username && { "Proxy-Authorization": `Basic ${credentials}` }) },
      agent: false,
      ca: trustedRoots(),
      signal,
    })
    connecting.on("connect", (response, socket) => {
      if (response.statusCode === 200) return resolve(socket)
      socket.destroy()
      reject(new DialError("refused", `The proxy ${url.origin} (HTTPS_PROXY) refused to connect to ${target} (HTTP ${response.statusCode}).`))
    })
    connecting.on("error", (error) =>
      reject(signal.aborted ? signal.reason : new DialError("refused", `The proxy ${url.origin} (HTTPS_PROXY) can't be used (${reason(error)}).`)),
    )
    connecting.end()
  })
}

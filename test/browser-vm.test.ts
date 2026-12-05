import { expect, test } from "vitest"

import { egressFor } from "../src/daemon/core/egress.ts"
import { renderSnapshot } from "../src/daemon/engine/tools.ts"
import type { BrowserAction } from "../src/shared/exec.ts"
import { cleanup, serveSite, vmContext, vmsUsable } from "./vm-helpers.ts"

const PAGE = (cookie: string) => `<!doctype html><title>Test page</title>
<h1>Welcome to the test site</h1>
<p id="cookie">cookie: ${cookie}</p>
<p style="display:none">hidden text</p>
<form onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Hello ' + document.getElementById('name').value">
  <input id="name" placeholder="Your name"><input type="password" name="pin" value="1234">
  <button id="go">Greet</button>
</form>
<div><span>one</span><a href="/next">Next page</a></div>
<p id="out"></p>`

const storage = (value: string) => ({
  cookies: [{ name: "sid", value, domain: "site.test", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" }],
  origins: [{ origin: "http://site.test", localStorage: [{ name: "token", value: `local-${value}` }] }],
})

test.skipIf(!vmsUsable())(
  "the Execution VM browser navigates, reads, types, clicks, evaluates and takes screenshots with the session's sign-ins",
  { timeout: 120_000 },
  async () => {
    const { ctx, share } = vmContext()
    await serveSite(ctx, (req, res) =>
      res.setHeader("content-type", "text/html").end(req.url === "/next" ? "<title>Second</title><h1>Second page</h1>" : PAGE(req.headers.cookie ?? "none")),
    )
    const vm = await ctx.bootVm({ kind: "execution", share, egress: egressFor(ctx, { allow: "none" }) })
    cleanup(() => vm.destroy())
    const browser = (action: BrowserAction) => vm.exec.call("browser", action)

    await vm.exec.call("secrets", { env: {}, storage: { cred_1: storage("from-credential") } })
    expect(await browser({ action: "navigate", url: "http://site.test/" })).toEqual({ text: 'Opened "Test page" (HTTP 200).', url: "http://site.test/" })

    const taken = await browser({ action: "snapshot" })
    const snapshot = { url: taken.url, text: renderSnapshot(taken.page!, taken.url) }
    expect(snapshot.url).toBe("http://site.test/")
    expect(snapshot.text).toContain("Test page\nhttp://site.test/")
    expect(snapshot.text).toContain("Welcome to the test site")
    expect(snapshot.text).toContain("cookie: sid=from-credential")
    expect(snapshot.text).not.toContain("hidden text")
    expect(snapshot.text).toContain('#name — input:text "Your name"')
    expect(snapshot.text).toContain('#go — button "Greet"')
    expect(snapshot.text).toContain('input[name="pin"] — input:password')
    expect(snapshot.text).not.toContain("1234")
    expect(snapshot.text).toContain('html > body > div > a — a "Next page"')

    expect((await browser({ action: "type", selector: "#name", text: "Ada" })).text).toContain("Typed into #name")
    expect((await browser({ action: "click", selector: "#go" })).text).toBe('Clicked #go. The page is now "Test page".')
    expect(await browser({ action: "eval", expression: "document.getElementById('out').textContent" })).toEqual({
      text: '"Hello Ada"',
      omittedBytes: 0,
      url: "http://site.test/",
    })
    expect((await browser({ action: "snapshot" })).page!.elements).toContainEqual({ selector: "#name", kind: "input:text", label: "Your name", value: "Ada" })
    expect((await browser({ action: "eval", expression: "({ token: localStorage.getItem('token'), agent: navigator.userAgent })" })).text).toMatch(
      /"token": "local-from-credential"[^]*Chrome\/\d+\.0\.0\.0 Safari/,
    )
    expect((await browser({ action: "eval", expression: "navigator.userAgent" })).text).not.toContain("Headless")

    const shot = await browser({ action: "screenshot", fullPage: true })
    expect(Buffer.from(shot.png!, "base64").subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    expect(shot.text).toBe('Screenshot of "Test page".')

    expect(await browser({ action: "click", selector: "text=Next page" })).toEqual({
      text: 'Clicked text=Next page. The page is now "Second".',
      url: "http://site.test/next",
    })

    await vm.exec.call("secrets", { env: {}, storage: { cred_1: storage("refreshed") } })
    expect((await browser({ action: "eval", expression: "location.href" })).text).toBe('"about:blank"')
    await browser({ action: "navigate", url: "http://site.test/" })
    expect((await browser({ action: "snapshot" })).page!.text).toContain("cookie: sid=refreshed")

    const failure = await browser({ action: "navigate", url: "http://nowhere.test/" }).catch((error: Error) => error.message)
    expect(failure).toMatch(/^net::ERR_\w+ at http:\/\/nowhere\.test\/$/)
    await expect(browser({ action: "eval", expression: "missing.value" })).rejects.toThrow(/^ReferenceError: missing is not defined$/)

    const processes = await vm.exec.call("bash", {
      command:
        "ps -eo user:12,args | grep -- '--type=[r]enderer' | grep -c '^agent '; ps -eo user:12,args | grep '[c]hrome' | grep -vc '^agent '; ps -eo args | grep -c -- '--no-[s]andbox'",
    })
    const [renderers, notAgent, unsandboxed] = processes.output.trim().split("\n").map(Number)
    expect(renderers).toBeGreaterThan(0)
    expect([notAgent, unsandboxed]).toEqual([0, 0])
  },
)

test.skipIf(!vmsUsable())("only Execution VMs have a browser", { timeout: 120_000 }, async () => {
  const { ctx, share } = vmContext()
  const vm = await ctx.bootVm({ kind: "plan", share })
  cleanup(() => vm.destroy())
  await expect(vm.exec.call("browser", { action: "snapshot" })).rejects.toThrow("Unknown method browser")
  await expect(vm.exec.call("login_start", {})).rejects.toThrow("Unknown method login_start")
})

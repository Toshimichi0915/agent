import { expect, test } from "vitest"

import { revalidate } from "../src/daemon/core/revalidate.ts"
import { json } from "../src/daemon/db/index.ts"
import { beginEnrollment, completeEnrollment } from "../src/daemon/relay/store.ts"
import { readLog, webVmOf } from "../src/daemon/web/sandbox.ts"
import { getSite, voidWebApprovals } from "../src/daemon/web/sites.ts"
import type { ApprovalPayload, PastRequestDetail, SessionDetail } from "../src/shared/model.ts"
import { requestOutcomeText } from "../src/shared/wording.ts"
import { client, ORIGIN } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { addWebSite, envCredential } from "./helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, until, webContext } from "./web-helpers.ts"

function webWorld(script: Parameters<typeof engineWorld>[0]) {
  const w = engineWorld(script)
  webContext(w.ctx, ORIGIN)
  const sessionBoot = w.ctx.bootVm
  const webVms = fakeWebVms(w.ctx)
  const webBoot = w.ctx.bootVm
  w.ctx.bootVm = (spec) => (spec.kind === "web" ? webBoot(spec) : sessionBoot(spec))
  return { ...w, webVms }
}

const toolNames = (call: { tools?: { name: string }[] }) => (call.tools ?? []).map((tool) => tool.name)
const resultOf = async (w: ReturnType<typeof webWorld>, id: string, name: string) =>
  (await w.events(id)).find((e) => e.kind === "tool_result" && e.name === name) as { output: string; isError?: boolean }

test("web app tools are offered only when web hosting is on, and web_restart only in Execution", async () => {
  const off = engineWorld([say("ok")])
  await off.start({ text: "hi" })
  expect(toolNames(off.llm.calls[0]!)).not.toContain("web_list")

  const w = webWorld([say("ok"), say("ok")])
  await w.start({ text: "hi" })
  expect(toolNames(w.llm.calls[0]!)).toEqual(expect.arrayContaining(["web_list", "web_logs", "request_web_site"]))
  expect(toolNames(w.llm.calls[0]!)).not.toContain("web_restart")
  await w.start({ text: "go", entryMode: "direct_execution" })
  expect(toolNames(w.llm.calls[1]!)).toContain("web_restart")
  expect(w.llm.calls[1]!.system).toContain("call web_restart")
})

test("the agent asks to host an app and a Workspace Admin approves it, which starts the app", async () => {
  const port = await freePort()
  const w = webWorld([
    use(["request_web_site", { name: "dash", command: siteInput(0).command, port, visibility: "private", reason: "so the team can see it" }]),
    say("It is up."),
  ])
  const id = await w.start({ text: "host the dashboard" }, w.bob)
  expect(w.row(id).status).toBe("awaiting_approval")
  const payload = json<ApprovalPayload>(w.pending(id)!.payload)
  expect(payload.site).toMatchObject({ name: "dash", port, visibility: "private", subdomain: "" })
  expect(w.llm.safety.some((call) => JSON.stringify(call.messages).includes("&lt;web-app>") || JSON.stringify(call.messages).includes("<web-app>"))).toBe(true)

  const approvalId = w.pending(id)!.id
  const card = (await client(w.ctx, w.bob).json<SessionDetail>("GET", `/api/sessions/${id}`)).approvals.find((approval) => approval.id === approvalId)!
  expect(card).toMatchObject({ canDecide: true, canApprove: false })
  expect((await client(w.ctx, w.bob)("POST", `/api/approvals/${approvalId}/decide`, { decision: "approve" })).status).toBe(403)
  await w.decide(id, { decision: "approve" })
  const result = JSON.parse((await resultOf(w, id, "request_web_site")).output) as { site_id: string; url: string; status: string }
  expect(result.status).toBe("starting")
  expect(result.url).toMatch(/^http:\/\/dash-[a-z0-9]{6}\.apps\.test:7443\/$/)
  expect(getSite(w.ctx, result.site_id)).toMatchObject({ created_by_user_id: w.alice.id, enabled: 1 })
  await until(() => webVmOf(w.ctx, w.teamWs)?.sites.get(result.site_id)?.state === "running", "the app")
})

test("an approver can save the app turned off and only for members, which the agent is told", async () => {
  const w = webWorld([use(["request_web_site", { name: "dash", command: "npm start", port: 3000, visibility: "public", reason: "demo" }]), say("Saved.")])
  const id = await w.start({ text: "host it" })
  const approvalId = w.pending(id)!.id
  const site = { ...json<ApprovalPayload>(w.pending(id)!.payload).site!, visibility: "private" }
  await w.decide(id, { decision: "approve", site, siteEnabled: false })
  const result = JSON.parse((await resultOf(w, id, "request_web_site")).output) as { site_id: string; status: string; note: string }
  expect(result).toMatchObject({ status: "off", note: expect.stringContaining("turned off") })
  expect(getSite(w.ctx, result.site_id)).toMatchObject({ enabled: 0, visibility: "private" })
  expect(webVmOf(w.ctx, w.teamWs)).toBeUndefined()
  const { approval } = await client(w.ctx, w.alice).json<PastRequestDetail>("GET", `/api/approvals/${approvalId}`)
  expect(approval.record).toMatchObject({ siteOff: true, edits: { site: ["visibility"] } })
  expect(requestOutcomeText(approval)).toBe("Approved as turned off, with changes")
})

test("a past request shows how the approver changed the app's edge caching", async () => {
  const w = webWorld([use(["request_web_site", { name: "dash", command: "npm start", port: 3000, visibility: "public", reason: "demo" }]), say("Saved.")])
  const id = await w.start({ text: "host it" })
  const approvalId = w.pending(id)!.id
  const site = { ...json<ApprovalPayload>(w.pending(id)!.payload).site!, cacheMode: "bypass" }
  await w.decide(id, { decision: "approve", site, siteEnabled: false })
  const { approval } = await client(w.ctx, w.alice).json<PastRequestDetail>("GET", `/api/approvals/${approvalId}`)
  expect(approval.record!.site).toMatchObject({ cacheMode: "bypass" })
  expect(approval.record!.edits).toEqual({ site: ["cacheMode"] })
})

test("approving an app past the relay's limit is refused until another app is turned off in exchange", async () => {
  const w = webWorld([
    use(["request_web_site", { name: "dash", command: siteInput(0).command, port: await freePort(), visibility: "private", reason: "demo" }]),
    say("Up."),
  ])
  const names = { instanceId: "demo", consoleHost: "hortus.test", webBaseDomain: "apps.test" }
  completeEnrollment(w.ctx, beginEnrollment(w.ctx, "relay.example.net", null), { ...names, policy: { max_web_sites: 1 } })
  w.ctx.config.relay.enabled = true
  const other = addWebSite(w.ctx, w.aliceWs, { subdomain: "other" })
  const id = await w.start({ text: "host it" })
  const refused = await client(w.ctx, w.alice)("POST", `/api/approvals/${w.pending(id)!.id}/decide`, { decision: "approve" })
  expect(refused.status).toBe(409)
  expect(w.pending(id)).toBeDefined()
  expect(getSite(w.ctx, other)!.enabled).toBe(1)
  await w.decide(id, { decision: "approve", swapSiteId: other })
  const result = JSON.parse((await resultOf(w, id, "request_web_site")).output) as { site_id: string; status: string }
  expect(result.status).toBe("starting")
  expect([getSite(w.ctx, other)!.enabled, getSite(w.ctx, result.site_id)!.enabled]).toEqual([0, 1])
})

test("a member may reject a request to host an app", async () => {
  const w = webWorld([use(["request_web_site", { name: "dash", command: "npm start", port: 3000, visibility: "public", reason: "demo" }]), say("Fine.")])
  const id = await w.start({ text: "host it" }, w.bob)
  await w.decide(id, { decision: "reject", reason: "not now" }, w.bob)
  expect((await resultOf(w, id, "request_web_site")).output).toContain("not now")
  expect(w.ctx.db.get("SELECT 1 FROM workspace_web_sites")).toBeUndefined()
})

test("invalid requests to host an app are answered right away", async () => {
  const w = webWorld([
    use(["request_web_site", { name: "dash", command: "npm start", port: 3000, cwd: "../outside", visibility: "public", reason: "demo" }]),
    say("Oops."),
  ])
  const id = await w.start({ text: "host it" })
  expect(await resultOf(w, id, "request_web_site")).toMatchObject({ isError: true })
  expect(w.pending(id)).toBeUndefined()
})

test("pending requests to host an app are dropped when the server starts with web hosting off", async () => {
  const w = webWorld([use(["request_web_site", { name: "dash", command: "npm start", port: 3000, visibility: "public", reason: "demo" }]), say("ok")])
  const id = await w.start({ text: "host it" })
  w.ctx.config.web.base_domain = null
  voidWebApprovals(w.ctx)
  await w.idle()
  expect(w.pending(id)).toBeUndefined()
  expect(w.row(id).status).toBe("waiting")
})

test("revoking a credential drops a pending request to host an app that uses it", async () => {
  const w = webWorld([
    use(["request_web_site", { name: "dash", command: "npm start", port: 3000, visibility: "public", credentials: ["api"], reason: "demo" }]),
    say("ok"),
  ])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "api")
  w.enable("credential", credential)
  const id = await w.start({ text: "host it" })
  expect(w.pending(id)?.kind).toBe("web_site_register")
  w.ctx.db.run("DELETE FROM workspace_resources WHERE resource_id = ?", credential)
  revalidate(w.ctx)
  expect(w.pending(id)).toBeUndefined()
})

test("web_list, web_logs and web_restart report on the workspace's apps", async () => {
  const port = await freePort()
  const w = webWorld([use(["web_list", {}]), use(["web_logs", { site: "demo", lines: 5 }]), use(["web_restart", { site: "demo" }]), say("Restarted.")])
  const siteId = await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(port, { command: `echo booted; ${siteInput(0).command}` }))
  await until(() => readLog(w.ctx, siteId).lines.some((line) => line.text === "booted"), "the app's output")
  const id = await w.start({ text: "restart the app", entryMode: "direct_execution" })
  expect(JSON.parse((await resultOf(w, id, "web_list")).output)).toMatchObject([
    { id: siteId, name: "demo", status: "running", port, visibility: "public", credentials: [], enabled: true, url: "http://demo.apps.test:7443/" },
  ])
  const logs = await resultOf(w, id, "web_logs")
  expect(logs.output).toContain("booted")
  expect((await w.detail(id)).accesses).toEqual(
    expect.arrayContaining([expect.objectContaining({ kind: "web_logs", label: "demo", integrity: "TAINTED", confidentiality: "PUBLIC" })]),
  )
  expect((await resultOf(w, id, "web_restart")).output).toBe("Restarted demo. It is running at http://demo.apps.test:7443/")
  expect(readLog(w.ctx, siteId).lines.filter((line) => line.text === "booted")).toHaveLength(2)
})

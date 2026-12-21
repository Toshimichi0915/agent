import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "change-requests",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
    const bob = await t.addUser(A, "bob")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id

    const site = {
      name: "report",
      subdomain: "report",
      command: "python3 -m http.server $PORT",
      port: 8000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
    }
    const service = {
      name: "cache",
      image: "redis:8",
      entrypoint: "",
      command: "",
      ports: [6379],
      env: [],
      credentialIds: [],
      registryCredentialId: null,
      healthcheck: "",
      memoryMb: null,
      stopGraceS: 10,
      mounts: [{ volumeId: null, newName: "cache-data", mountPath: "/data", readOnly: false }],
    }
    const env = [{ key: "STRIPE_KEY", value: "stripe-value", secret: true }]
    const credential = { scope: "global", kind: "env", name: "stripe", description: "", confidentiality: "PUBLIC", acl: [], targetDomains: [], env }
    const stripe = (await t.api(A, "POST", "/api/credentials", credential)).body.id
    await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${stripe}`)
    const created = {
      site: await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, { ...site, enabled: false }),
      service: await t.api(A, "POST", `/api/workspaces/${wid}/services`, { ...service, enabled: false }),
      queue: await t.api(A, "POST", `/api/workspaces/${wid}/services`, { ...service, name: "queue", mounts: [], enabled: false }),
    }
    for (const [key, { status, body }] of Object.entries(created)) assert(status === 200, `adding the ${key} failed: ${JSON.stringify(body)}`)
    const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
    const volume = (await snapshot()).serviceVolumes[0]
    const ask = (session, kind, key, before, change, id = created[key].body.id, revision = 1) =>
      t.db((db) =>
        seedSession(db, {
          id: session,
          workspaceId: wid,
          userId: bob,
          title: session,
          status: "awaiting_approval",
          events: [["plan", "user_msg", { text: "Change it", userId: bob, attachmentIds: [] }]],
          approval: {
            kind,
            payload: {
              callId: "c1",
              reason: "The team asked for it.",
              [key]: { ...before, ...change, fromMode: "execution", target: { id, revision, before } },
              review: { warnings: [], taintedOrigin: false },
            },
          },
        }),
      )
    ask("s_site", "web_site_update", "site", { ...site, enabled: false }, { visibility: "public", subdomain: "forecast" })
    const kept = { ...service, enabled: false, mounts: [{ volumeId: volume.id, newName: "", mountPath: "/data", readOnly: false }] }
    ask("s_service", "service_update", "service", kept, { mounts: [], env: [{ key: "MODE", value: "fast" }] })
    const cardOf = (page, name) => page.locator("#main section", { has: page.getByRole("heading", { name }) })

    const B = await t.page()
    await B.setViewportSize({ width: 380, height: 800 })
    await t.login(B, "bob", USER_PW)
    await B.goto(`${t.BASE}/w/${wid}/s/s_site`)
    const bobCard = cardOf(B, "Request to change a web app")
    await bobCard.getByText(/can approve a change to a web app\. You can still reject it\./).waitFor()
    assert(await bobCard.getByRole("button", { name: "Approve change" }).isDisabled(), "a member should not be able to approve the change")
    assert((await bobCard.getByText("Edit settings before approving").count()) === 0, "a member should not be offered to edit the change")
    await bobCard.getByText("All settings after the change").click()
    await bobCard.getByText("python3 -m http.server $PORT").waitFor()
    const overflow = await B.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    assert(overflow <= 0, `the card should fit a 380 px wide screen, but it is ${overflow} px too wide`)

    await A.goto(`${t.BASE}/w/${wid}/s/s_site`)
    const card = cardOf(A, "Request to change a web app")
    await card.getByText("Anyone on the internet will be able to open this app once it's turned on.").waitFor()
    await card.getByText("Links to report.apps.test stop working.").waitFor()
    const text = await card.innerText()
    for (const part of ["This changes the web app report.", "The team asked for it.", "Workspace members", "Anyone with the link", "forecast.apps.test"])
      assert(text.includes(part), `the card should show “${part}”:\n${text}`)
    assert(!/^Start command$/m.test(text), `the card should list only the settings that change:\n${text}`)

    await card.getByText("Edit settings before approving").click()
    await card.getByLabel("Port").fill("80")
    await card.getByText("To approve this, fix the problem under Port first.").waitFor()
    assert(await card.getByRole("button", { name: "Approve change" }).isDisabled(), "an invalid port should block approval")
    await card.getByLabel("Port").fill("")
    await card.getByText("Not filled in").waitFor()
    await card.getByLabel("Port").fill("8001")
    await card.getByLabel("Start command").fill("")
    await card.locator("textarea[aria-invalid=true]").waitFor()
    await card.getByLabel("Start command").fill(site.command)
    await card.getByLabel("Address").fill("")
    await card.getByText("Links to report.apps.test stop working.").waitFor({ state: "detached" })
    await card.getByLabel("Address").fill("forecast")
    await card.getByText("Links to report.apps.test stop working.").waitFor()
    await card.getByRole("radio", { name: /Workspace members/ }).check()
    await card.getByText("The agent asked for: Anyone with the link").waitFor()
    await card.getByRole("button", { name: "Approve change" }).click()
    await A.getByText("Approved. The change was made.", { exact: true }).waitFor()
    const savedSite = (await snapshot()).webSites[0]
    assert(
      savedSite.port === 8001 && savedSite.visibility === "private" && savedSite.subdomain === "forecast" && !savedSite.enabled,
      `the app was not saved as edited: ${JSON.stringify(savedSite)}`,
    )

    await A.goto(`${t.BASE}/w/${wid}/s/s_service`)
    const serviceCard = cardOf(A, "Request to change a service")
    await serviceCard.getByText("Detached, its data is kept").waitFor()
    await serviceCard.getByText(/Without a volume, what the service stores from now on is lost/).waitFor()
    await serviceCard.getByText("MODE=fast").first().waitFor()
    await serviceCard.getByText("Edit settings before approving").click()
    await serviceCard.getByRole("textbox", { name: "Value of MODE" }).fill("slow")
    await serviceCard.getByText("MODE=slow").first().waitFor()
    await serviceCard.getByRole("button", { name: "Approve change" }).click()
    await A.getByText("Approved. The change was made.", { exact: true }).waitFor()
    const after = await snapshot()
    assert(after.services[0].env[0].value === "slow" && !after.services[0].mounts.length, `the service was not changed: ${JSON.stringify(after.services[0])}`)
    assert(after.serviceVolumes.length === 1, "the detached volume should be kept")

    t.db((db) => db.prepare("UPDATE workspace_services SET enabled = 1 WHERE id = ?").run(created.queue.body.id))
    const queue = { ...service, name: "queue", mounts: [], enabled: true }
    const lost = "It has no volume, so what it stores now is lost."
    for (const [session, change, warning] of [
      ["s_off", { enabled: false }, `The service stops, and apps that use it can't connect until it's turned on again. ${lost}`],
      ["s_image", { image: "redis:9" }, `The service restarts if it is running. ${lost}`],
      ["s_registry", { registryCredentialId: stripe }, null],
    ]) {
      ask(session, "service_update", "service", queue, change, created.queue.body.id)
      await A.goto(`${t.BASE}/w/${wid}/s/${session}`)
      await serviceCard.getByText("This changes the service queue.").waitFor()
      if (warning) await serviceCard.getByText(warning, { exact: true }).waitFor()
      else assert((await serviceCard.getByText(lost).count()) === 0, "changing only the registry sign-in restarts nothing, so no data loss should be announced")
    }

    const saved = Object.fromEntries(Object.entries(savedSite).filter(([key]) => key in site || key === "enabled"))
    ask("s_same", "web_site_update", "site", saved, { port: 8002 }, savedSite.id, 2)
    await A.goto(`${t.BASE}/w/${wid}/s/s_same`)
    await card.getByText("Edit settings before approving").click()
    await card.getByLabel("Port").fill("8001")
    await card.getByText("These are the current settings, so approving changes nothing.").waitFor()
    await card.getByRole("button", { name: "Approve change" }).click()
    await A.getByText("Approved. These were already the settings, so nothing changed.", { exact: true }).waitFor()

    const exposed = { ...service, name: "queue", mounts: [], enabled: true, memoryMb: 1500 }
    t.db((db) => db.prepare("UPDATE workspace_services SET memory_mb = 1500 WHERE id = ?").run(created.queue.body.id))
    ask("s_memory", "service_update", "service", exposed, { memoryMb: 1536 }, created.queue.body.id)
    await A.goto(`${t.BASE}/w/${wid}/s/s_memory`)
    await serviceCard.getByText("1500 MB").waitFor()
    await serviceCard.getByText("1536 MB").waitFor()

    const pair = [
      { key: "MODE", value: "fast" },
      { key: "LEVEL", value: "2" },
    ]
    ask("s_order", "service_update", "service", exposed, { ports: [443, 8080], env: pair }, created.queue.body.id)
    await A.goto(`${t.BASE}/w/${wid}/s/s_order`)
    await serviceCard.getByText("Edit settings before approving").click()
    const ports = serviceCard.getByLabel("Ports")
    await ports.fill("")
    await ports.pressSequentially("8080, 4430")
    assert((await ports.inputValue()) === "8080, 4430", `typing “8080, 4430” turned into “${await ports.inputValue()}”`)
    await serviceCard.getByRole("button", { name: "Remove MODE" }).click()
    await serviceCard.getByRole("button", { name: "Add variable" }).click()
    await serviceCard.getByRole("textbox", { name: "Name of variable 2" }).fill("MODE")
    await serviceCard.getByRole("textbox", { name: "Value of MODE" }).pressSequentially("faster")
    const level = await serviceCard.getByRole("textbox", { name: "Value of LEVEL" }).inputValue()
    assert(level === "2", `typing the value of MODE changed LEVEL to “${level}”`)

    t.db((db) => db.prepare("UPDATE workspace_web_sites SET visibility = 'public' WHERE id = ?").run(savedSite.id))
    ask("s_open", "web_site_update", "site", { ...saved, visibility: "public" }, { enabled: true, name: "renamed" }, savedSite.id, 2)
    await A.goto(`${t.BASE}/w/${wid}/s/s_open`)
    await card.getByText("Anyone on the internet will be able to open this app.", { exact: true }).waitFor()
    await t.api(A, "POST", "/api/approvals/a_s_open/decide", { decision: "reject" })
    await A.goto(`${t.BASE}/inbox/requests?type=web_site_update&outcome=rejected`)
    await A.locator("#main li", { hasText: "Request to change a web app" }).getByText(savedSite.name, { exact: true }).waitFor()

    ask("s_rejected", "web_site_update", "site", saved, { credentialIds: [stripe] })
    const rejected = await t.api(A, "POST", "/api/approvals/a_s_rejected/decide", { decision: "reject" })
    assert(rejected.status === 200, `rejecting failed: ${JSON.stringify(rejected.body)}`)
    await A.goto(`${t.BASE}/inbox/requests?request=a_s_rejected`)
    await A.getByRole("dialog").getByText("Asked for:").waitFor()
    assert(
      (await A.getByRole("dialog")
        .getByText(/^Added/)
        .count()) === 0,
      "a rejected request should not say that something was added",
    )

    t.db((db) =>
      seedSession(db, {
        id: "s_new",
        workspaceId: wid,
        userId: bob,
        status: "awaiting_approval",
        approval: {
          kind: "web_site_register",
          payload: { callId: "c1", reason: "Host the docs.", site: { ...site, name: "docs", subdomain: "docs", port: 8100, cwd: "web/", fromMode: "plan" } },
        },
      }),
    )
    const approved = await t.api(A, "POST", "/api/approvals/a_s_new/decide", { decision: "approve" })
    assert(approved.status === 200, `approving failed: ${JSON.stringify(approved.body)}`)
    await A.goto(`${t.BASE}/inbox/requests?request=a_s_new`)
    await A.getByRole("dialog").getByText("/workspace/web", { exact: true }).waitFor()
    assert(
      (await A.getByRole("dialog")
        .getByText(/The agent asked for:/)
        .count()) === 0,
      "a request approved as it was should show no difference",
    )

    await B.goto(`${t.BASE}/inbox/requests?request=a_s_service`)
    const past = B.getByRole("dialog")
    await past.getByText("Detached, its data is kept").waitFor()
    await past.getByText("MODE=slow").first().waitFor()
    await past
      .getByText(/The agent asked for:/)
      .first()
      .waitFor()
  },
  { config: { web: { base_domain: "apps.test" } } },
)

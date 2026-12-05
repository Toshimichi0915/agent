import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "web-login-next",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "hosting", ownerKind: "user", ownerId: me.id })).body.id
    const site = (
      await t.api(A, "POST", `/api/workspaces/${wid}/web-sites`, {
        name: "dash",
        subdomain: "dash",
        command: "npm start",
        port: 3000,
        cwd: ".",
        visibility: "private",
        credentialIds: [],
        enabled: true,
      })
    ).body.id
    await A.context().close()

    const P = await t.page()
    const callback = (returnTo) =>
      P.waitForRequest(
        (r) =>
          r.url().startsWith("http://dash.apps.test:") &&
          r.url().includes("/__hortus_auth/callback?ticket=") &&
          new URL(r.url()).searchParams.get("return_to") === returnTo,
      )

    await P.goto(`${t.BASE}/auth/web?site=${site}&return_to=${encodeURIComponent("/reports?week=3")}`)
    await P.waitForURL((u) => u.pathname === "/login")
    assert(new URL(P.url()).searchParams.get("next")?.startsWith("/auth/web?"), `the app should send visitors to sign in with a way back: ${P.url()}`)
    await P.getByText("Sign in to open the web app").waitFor()
    await P.getByLabel("Username").fill("admin")
    await P.getByLabel("Password").fill(ADMIN_PW)
    const first = callback("/reports?week=3")
    await P.getByRole("button", { name: "Sign in", exact: true }).click()
    await first

    const again = callback("/again")
    await P.goto(`${t.BASE}/login?next=${encodeURIComponent(`/auth/web?site=${site}&return_to=/again`)}`).catch(() => {})
    await again

    await P.goto(`${t.BASE}/login?next=${encodeURIComponent("https://evil.example/")}`)
    await P.waitForURL((u) => u.pathname.startsWith("/w/"))
    assert(new URL(P.url()).origin === t.BASE, `a next address other than a web app sign-in should be ignored, but the page went to ${P.url()}`)
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)

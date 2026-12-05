import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("ss-popover", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const id = (
    await t.api(A, "POST", "/api/credentials", {
      scope: "global",
      kind: "env",
      name: "deploy-token",
      description: "",
      confidentiality: "PRIVATE",
      acl: [{ kind: "user", id: me.id }],
      targetDomains: [],
      env: [{ key: "DEPLOY", value: "x", secret: true }],
    })
  ).body.id
  await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${id}`)
  const named = (popup) =>
    popup.evaluate((el) => {
      const text = (attr) =>
        (el.getAttribute(attr) ?? "")
          .split(" ")
          .map((x) => document.getElementById(x)?.textContent ?? "")
          .join(" ")
          .trim()
      return { name: el.getAttribute("aria-label") ?? text("aria-labelledby"), about: text("aria-describedby") }
    })
  const focused = () => A.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim())

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByRole("button", { name: /How to start/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  const trigger = A.getByRole("button", { name: /Credentials and connectors/ })
  await trigger.click()
  const picker = A.getByRole("dialog", { name: "Give this session access to" })
  await picker.waitFor()
  assert(/safety check/.test((await named(picker)).about), `the picker should be described by its explanation, got ${JSON.stringify(await named(picker))}`)
  const row = picker.locator("label", { hasText: "deploy-token" })
  await row.hover()
  const contrast = await row.evaluate((label) => {
    const paint = (colors) => {
      const canvas = document.createElement("canvas")
      canvas.width = canvas.height = 1
      const g = canvas.getContext("2d")
      for (const color of colors) {
        g.fillStyle = color
        g.fillRect(0, 0, 1, 1)
      }
      const [r, gr, b] = [...g.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r + 0.7152 * gr + 0.0722 * b
    }
    const text = label.querySelector("span.text-muted-foreground")
    const back = paint([getComputedStyle(label.closest("[role=dialog]")).backgroundColor, getComputedStyle(label).backgroundColor])
    const fore = paint([
      getComputedStyle(label.closest("[role=dialog]")).backgroundColor,
      getComputedStyle(label).backgroundColor,
      getComputedStyle(text).color,
    ])
    return (Math.max(back, fore) + 0.05) / (Math.min(back, fore) + 0.05)
  })
  console.log(`hovered checklist row description contrast: ${contrast.toFixed(2)}`)
  assert(contrast >= 4.5, `the hovered row's description should reach 4.5:1, got ${contrast.toFixed(2)}`)
  await row.click()
  await A.keyboard.press("Escape")
  await picker.waitFor({ state: "detached" })
  assert(/1 selected/.test(await focused()), `closing the picker should return focus to its button, got ${await focused()}`)
  await trigger.click()
  await picker.waitFor()
  await A.getByRole("heading", { name: "What should hortus work on?" }).click()
  await picker.waitFor({ state: "detached" })

  const composer = A.getByLabel("Message to hortus")
  await composer.fill(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"))
  await A.getByRole("link", { name: "Schedules" }).click()
  await A.waitForURL(/schedules/)
  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  const scrolled = await composer.evaluate((el) => ({ end: el.selectionStart === el.value.length, bottom: el.scrollHeight - el.scrollTop - el.clientHeight }))
  assert(scrolled.end && scrolled.bottom < 4, `a long restored draft should show its end, got ${JSON.stringify(scrolled)}`)

  await A.goto(`${t.BASE}/settings/admin/credentials`)
  await A.getByRole("button", { name: "New credential" }).click()
  const form = A.getByRole("dialog", { name: /credential/i }).first()
  await form.getByRole("button", { name: "Add people or groups" }).click()
  const people = A.getByRole("dialog", { name: "Add people or groups" })
  await people.waitFor()
  await people.locator("label", { hasText: "admin" }).first().click()
  await A.keyboard.press("Escape")
  await people.waitFor({ state: "detached" })
  assert(await form.isVisible(), "Escape in the people picker should close only the picker")
  for (let i = 0; i < 20 && (await focused()) !== "Add people or groups"; i++) await A.waitForTimeout(50)
  assert((await focused()) === "Add people or groups", `closing the people picker should return focus to its button, got ${await focused()}`)
})

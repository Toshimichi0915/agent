import { expect, test, vi } from "vitest"

import { editConfig, savedConfig } from "../src/daemon/config.ts"
import { originOf } from "../src/daemon/web/auth.ts"
import { serverWithRelay } from "./cli-helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

const OWN = { console: "https://hortus.mine.net", web: "apps.mine.net" }

test.each(["off", "status"])(
  "with the relay off, `hortus relay %s` also says that web.base_domain belongs to the relay, so that web apps get their own addresses back",
  async (command) => {
    const { ctx, run, withToken } = await serverWithRelay((config) => {
      config.console.base_url = OWN.console
      config.web.base_domain = OWN.web
    })
    const site = { subdomain: "blog" }
    expect(originOf(ctx, site)).toBe("https://blog.apps.mine.net")
    expect((await withToken()).code).toBe(0)
    const off = await run(["off"])
    const { stdout } = command === "off" ? off : await run([command])
    expect(stdout).toContain(`set console.base_url in ${ctx.paths.config} back to ${OWN.console}`)

    editConfig(ctx, ({ console }) => void (console.base_url = OWN.console))
    const restarted = { ...ctx, config: savedConfig(ctx.paths) }
    expect(originOf(restarted, site)).toBe("https://blog.demo.hortus.app")
    expect(stdout).toContain("web.base_domain")
  },
)

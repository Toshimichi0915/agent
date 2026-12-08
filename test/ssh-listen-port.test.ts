import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"

test("an ssh.listen port above 65535 is refused when the config is read, instead of crashing hortusd at startup", () => {
  expect(configSchema.safeParse({ ssh: { listen: "0.0.0.0:70000" } }).success).toBe(false)
})

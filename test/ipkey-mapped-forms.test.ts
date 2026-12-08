import { expect, test } from "vitest"

import { ipKey } from "../src/daemon/core/auth.ts"

test("every spelling of an IPv4-mapped address is rate-limited as its IPv4 address, not as one shared ::/64", () => {
  expect(ipKey("::ffff:7f00:1")).toBe("127.0.0.1")
  expect(ipKey("0:0:0:0:0:ffff:1.2.3.4")).toBe("1.2.3.4")
  expect(ipKey("0:0:0:0:0:ffff:5.6.7.8")).not.toBe(ipKey("0:0:0:0:0:ffff:1.2.3.4"))
})

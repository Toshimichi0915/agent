import { test, vi } from "vitest"

import { relayWorld, startClient, until } from "./relay-helpers.ts"

test("turning relay use off tells the relay at once, also while hortus waits 15 minutes before it connects again", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const { ctx, relay } = await relayWorld()
  const client = startClient(ctx)
  await until(() => client.current?.routesUnanswered === false)
  relay.active!.end("GOAWAY", { code: "instance_suspended" })
  await until(() => client.current === null && client.problem !== null)

  ctx.config.relay.enabled = false
  client.settingsChanged()
  await until(() => relay.connections[1]?.goaway === "instance_leaving", "the relay wasn't told that relay use is off")
})

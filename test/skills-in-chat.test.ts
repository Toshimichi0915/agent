import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { createTrigger, handleInbound, type Inbound } from "../src/daemon/core/triggers.ts"
import { setExternalId } from "../src/daemon/core/users.ts"
import { settled } from "../src/daemon/engine/run.ts"
import type { Integrity } from "../src/shared/model.ts"
import { engineWorld, say } from "./engine-helpers.ts"

function chat(integrity: Integrity, script = [say("ok")]) {
  const e = engineWorld(script)
  const { ctx, root, alice, team, teamWs } = e
  const slack = createIntegration(ctx, root, { name: "slack", platform: "slack", config: { bot_token: "t", signing_secret: "s" } })
  createTrigger(ctx, root, {
    name: "eng",
    integrationId: slack,
    externalChannelId: "C0123ABCD",
    confidentiality: "PRIVATE",
    integrity,
    triggerMode: "all",
    acl: [{ kind: "group", id: team }],
    workspaceId: teamWs,
  })
  setExternalId(ctx, root, alice.id, "slack", "UALICE")
  const root_ = join(getWorkspace(ctx, teamWs)!.fs_path, "workspace")
  mkdirSync(join(root_, ".agents/skills/triage"), { recursive: true })
  writeFileSync(join(root_, ".agents/skills/triage/SKILL.md"), "Triage $ARGUMENTS.")
  mkdirSync(dirname(join(root_, ".agents/skills/broken/SKILL.md")), { recursive: true })
  writeFileSync(join(root_, ".agents/skills/broken/SKILL.md"), "---\nname: [x\n---\nb")
  let n = 0
  const send = async (text: string) => {
    n++
    const outcome = await handleInbound(ctx, {
      platform: "slack",
      channel: "C0123ABCD",
      dm: false,
      thread: "1700000000.000100",
      messageId: `1700000000.00010${n}`,
      externalUserId: "UALICE",
      text,
      mentionsBot: false,
    } satisfies Inbound)
    await settled(ctx)
    return outcome!
  }
  return { ...e, send }
}

test("on a trusted chat channel a skill runs after the bot mention, and the message is kept as it was written", async () => {
  const e = chat("CLEAN")
  const { sessionId } = await e.send("<@UBOT> /triage the flaky test")
  const events = await e.events(sessionId)
  expect(events.map((event) => event.kind)).toEqual(["workspace_context_snapshot", "trigger_msg", "skill_invocation", "assistant_msg"])
  expect(events[1]!.text).toBe("<@UBOT> /triage the flaky test")
  expect(events[2]!.skill).toMatchObject({ handle: "triage", args: "the flaky test", bodyMd: "Triage the flaky test." })
})

test("a skill error on a trusted chat channel keeps the session waiting with a notice instead of running the agent", async () => {
  const e = chat("CLEAN")
  const { sessionId, action } = await e.send("/broken please")
  expect(action).toBe("started")
  expect(e.row(sessionId).status).toBe("waiting")
  expect(e.llm.calls).toEqual([])
  expect(e.vms).toEqual([])
  const events = await e.events(sessionId)
  expect(events.map((event) => event.kind)).toEqual(["trigger_msg", "system_notice"])
  expect(events[1]!.text).toMatch(
    /^The skill in this message could not be started, so the agent is waiting for your reply\. The skill \/broken can't be used\. .* Fix its SKILL\.md and try again\.$/,
  )

  await e.send("/triage now")
  expect(e.row(sessionId).status).toBe("waiting")
  expect((await e.events(sessionId)).map((event) => event.kind).slice(2)).toEqual([
    "workspace_context_snapshot",
    "trigger_msg",
    "skill_invocation",
    "assistant_msg",
  ])
})

test("on an untrusted chat channel a leading slash is just text", async () => {
  const e = chat("TAINTED")
  const { sessionId } = await e.send("/triage everything")
  const kinds = (await e.events(sessionId)).map((event) => event.kind)
  expect(kinds).not.toContain("skill_invocation")
  expect(kinds).toContain("trigger_msg")
})

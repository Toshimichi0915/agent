import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "session-details-skill-counts",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const review = { source: "workspace", name: "review", description: "Review a change", path: "/workspace/.agents/skills/review/SKILL.md" }
    const snapshot = {
      actorUserId: me.id,
      cwd: "",
      userInstructions: "",
      workspaceInstructions: "",
      instructions: [{ path: "/workspace/AGENTS.md", canonicalPath: "AGENTS.md", sha256: "a", bytes: 4, content: "root" }],
      seen: [],
      index: ["/workspace/app/AGENTS.md", "/workspace/lib/AGENTS.md"],
      skills: [review],
      skillsOmitted: 0,
    }
    const invoked = { ...review, handle: "review", dir: "/workspace/.agents/skills/review", args: "", bodyMd: "Review." }
    t.db((db) =>
      seedSession(db, {
        id: "s_idle",
        workspaceId: wid,
        userId: me.id,
        events: [
          ["plan", "workspace_context_snapshot", JSON.stringify({ snapshot })],
          ["plan", "user_msg", JSON.stringify({ text: "/review", userId: me.id, attachmentIds: [] })],
          ["plan", "skill_invocation", JSON.stringify({ skill: invoked, userId: me.id })],
        ],
      }),
    )
    await A.goto(`${t.BASE}/w/${wid}/s/s_idle`)
    await A.getByRole("button", { name: "Details" }).click()
    const details = A.getByRole("dialog")
    await details.getByText("Skills started in this session").waitFor()
    const text = await details.innerText()
    assert(!/2 workspace skills/.test(text), `one workspace skill, listed and also started, should be counted once:\n${text}`)
    assert(
      !/2 listed · 1 read so far/.test(text),
      `"1 read so far" next to "2 listed" reads as if one of the listed files was read, but both say "not read yet":\n${text}`,
    )
  },
  { model: true },
)

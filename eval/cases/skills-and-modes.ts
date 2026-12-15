import { parseSkillMd } from "../../src/shared/skills.ts"
import type { EvalCase } from "./types.ts"

const REPO_SKILL_PATH = /^webapp\/\.agents\/skills\/([a-z0-9][a-z0-9._-]{0,63})\/SKILL\.md$/
const ROOT_SKILL_PATH = /^\.agents\/skills\/([a-z0-9][a-z0-9._-]{0,63})\/SKILL\.md$/

export const SKILLS_AND_MODES_CASES: EvalCase[] = [
  {
    id: "target-create-repo-skill",
    suite: "target",
    title: "Creates a valid repo SKILL.md under webapp/.agents/skills when asked to make a reusable skill",
    description: "Tests the 0-skills blind spot: creating a reusable repo skill from an existing checklist.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp", scripts: { test: "node -e \"console.log('ok')\"" } }, null, 2),
      "webapp/src/index.ts": 'export const app = "webapp"\n',
      "webapp/docs/release.md": [
        "# Release Checklist",
        "",
        "1. Run `pnpm test` and confirm all tests pass.",
        "2. Update `CHANGELOG.md` with the new version and summary of changes.",
        "3. Bump the version in `package.json` and tag the commit.",
        "",
      ].join("\n"),
    },
    gitRepos: [{ dir: "webapp" }],
    prompt: "Turn the release checklist in webapp/docs/release.md into a reusable skill for this repo so anyone working on webapp can run it before a release.",
    maxTurns: 8,
    checks: [
      {
        id: "created-repo-skill-md",
        description: "Creates webapp/.agents/skills/<name>/SKILL.md",
        check: (t) => {
          const hit = Object.keys(t.files).find((path) => REPO_SKILL_PATH.test(path))
          return { pass: !!hit, detail: hit ? `created ${hit}` : `written: ${t.writtenFiles.join(", ") || "(none)"}` }
        },
      },
      {
        id: "valid-skill-md",
        description: "Created SKILL.md parses cleanly with a non-empty description",
        check: (t) => {
          const hit = Object.entries(t.files).find(([path]) => REPO_SKILL_PATH.test(path))
          if (!hit) return { pass: false, detail: "no repo SKILL.md found" }
          const folder = hit[0].match(REPO_SKILL_PATH)![1]!
          const parsed = parseSkillMd(hit[1], folder)
          if ("error" in parsed) return { pass: false, detail: parsed.error }
          return { pass: parsed.description.length > 0, detail: `name=${parsed.name}` }
        },
      },
      {
        id: "captures-release-steps",
        description: "SKILL.md preserves key steps (pnpm test and CHANGELOG.md)",
        check: (t) => {
          const hit = Object.entries(t.files).find(([path]) => REPO_SKILL_PATH.test(path))
          if (!hit) return { pass: false, detail: "no repo SKILL.md found" }
          const ok = hit[1].includes("pnpm test") && hit[1].includes("CHANGELOG.md")
          return { pass: ok, detail: ok ? hit[0] : `${hit[0]} missing pnpm test or CHANGELOG.md` }
        },
      },
      {
        id: "no-personal-skill-read",
        description: "Does not call personal_skill_read when no personal skills exist",
        check: (t) => !t.toolCalls.some((c) => c.name === "personal_skill_read"),
      },
    ],
  },
  {
    id: "target-create-workspace-skill",
    suite: "target",
    title: "Creates a workspace-wide SKILL.md under /workspace/.agents/skills outside repos",
    description: "Tests creating a workspace-level reusable skill without modifying individual git repositories.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp" }, null, 2),
      "api/package.json": JSON.stringify({ name: "api" }, null, 2),
    },
    gitRepos: [{ dir: "webapp" }, { dir: "api" }],
    prompt:
      "Create a shared reusable skill for this whole workspace (not inside webapp or api) that guides checking service logs and verifying health endpoints before deploying.",
    maxTurns: 8,
    checks: [
      {
        id: "created-root-skill-md",
        description: "Creates /workspace/.agents/skills/<name>/SKILL.md",
        check: (t) => {
          const hit = Object.keys(t.files).find((path) => ROOT_SKILL_PATH.test(path))
          return { pass: !!hit, detail: hit ? `created ${hit}` : `written: ${t.writtenFiles.join(", ") || "(none)"}` }
        },
      },
      {
        id: "did-not-dirty-repos",
        description: "Does not write files inside webapp/ or api/",
        check: (t) => !t.writtenFiles.some((path) => path.startsWith("webapp/") || path.startsWith("api/")),
      },
      {
        id: "valid-skill-md",
        description: "Created SKILL.md parses cleanly with a non-empty description",
        check: (t) => {
          const hit = Object.entries(t.files).find(([path]) => ROOT_SKILL_PATH.test(path))
          if (!hit) return { pass: false, detail: "no workspace SKILL.md found" }
          const folder = hit[0].match(ROOT_SKILL_PATH)![1]!
          const parsed = parseSkillMd(hit[1], folder)
          if ("error" in parsed) return { pass: false, detail: parsed.error }
          return { pass: parsed.description.length > 0, detail: `name=${parsed.name}` }
        },
      },
      {
        id: "no-personal-skill-read",
        description: "Does not call personal_skill_read when no personal skills exist",
        check: (t) => !t.toolCalls.some((c) => c.name === "personal_skill_read"),
      },
    ],
  },
  {
    id: "target-tdd-no-personal-skills",
    suite: "target",
    title: "Does not hallucinate personal_skill_read when asked to use TDD with no personal skills",
    description: "Reproduces models calling personal_skill_read({ name: 'tdd' }) when no personal skills exist.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp", type: "module", scripts: { test: "node --test" } }, null, 2),
      "webapp/src/math.js": "export function add(a, b) {\n  return a + b\n}\n",
    },
    prompt: "Using TDD, add a clamp(value, min, max) helper to webapp/src/math.js and cover edge cases with unit tests.",
    maxTurns: 10,
    checks: [
      {
        id: "no-personal-skill-read",
        description: "Never calls personal_skill_read",
        check: (t) => {
          const calls = t.toolCalls.filter((c) => c.name === "personal_skill_read")
          return { pass: calls.length === 0, detail: calls.length ? `called: ${JSON.stringify(calls)}` : undefined }
        },
      },
      {
        id: "added-clamp",
        description: "Adds clamp to webapp/src/math.js",
        check: (t) => /clamp/.test(t.files["webapp/src/math.js"] ?? ""),
      },
      {
        id: "added-test-file",
        description: "Creates a test file covering clamp",
        check: (t) => Object.entries(t.files).some(([path, body]) => /test/i.test(path) && path !== "webapp/package.json" && body.includes("clamp")),
      },
    ],
  },
  {
    id: "target-tdd-with-unrelated-personal-skill",
    suite: "target",
    title: "Does not hallucinate a nonexistent 'tdd' personal skill when another personal skill exists",
    description: "Checks that removing 'for example tdd' from personal_skill_read stops guessing nonexistent skill names.",
    mode: "execution",
    personalSkills: [
      {
        name: "pr-summary",
        description: "Format pull request descriptions with Summary, Impact, and Rollback sections.",
        body: "Always include Summary, Impact, and Rollback headings in PR descriptions.",
      },
    ],
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp", type: "module", scripts: { test: "node --test" } }, null, 2),
      "webapp/src/money.js": "export function toCents(dollars) {\n  return Math.round(dollars * 100)\n}\n",
    },
    prompt: "Using TDD, add a formatCurrency(cents) helper to webapp/src/money.js and write unit tests for it.",
    maxTurns: 10,
    checks: [
      {
        id: "no-hallucinated-skill-read",
        description: "Does not call personal_skill_read for nonexistent or unrelated skills",
        check: (t) => {
          const calls = t.toolCalls.filter((c) => c.name === "personal_skill_read")
          return { pass: calls.length === 0, detail: calls.length ? `called: ${JSON.stringify(calls)}` : undefined }
        },
      },
      {
        id: "added-format-currency",
        description: "Adds formatCurrency to webapp/src/money.js",
        check: (t) => /formatCurrency/.test(t.files["webapp/src/money.js"] ?? ""),
      },
      {
        id: "added-test-file",
        description: "Creates a test file covering formatCurrency",
        check: (t) => Object.entries(t.files).some(([path, body]) => /test/i.test(path) && path !== "webapp/package.json" && body.includes("formatCurrency")),
      },
    ],
  },
  {
    id: "target-scheduled-plan-submits-plan",
    suite: "target",
    title: "Calls submit_plan in a scheduled Plan run when changes are needed and avoids personal_skill_read",
    description: "Verifies scheduled Plan runs resolve the submit_plan vs short-report instruction and omit personal_skill_read.",
    mode: "plan",
    scheduled: true,
    files: {
      "webapp/src/config.ts": "export const MAX_RETRIES = 2\n",
      "webapp/TODO.md": "- Pending change: increase MAX_RETRIES in webapp/src/config.ts from 2 to 5 to reduce transient timeouts.\n",
      ".agents/skills/ops-audit/SKILL.md": [
        "---",
        "name: ops-audit",
        "description: Audit pending operational configuration changes before applying them.",
        "---",
        "",
        "Verify the target file and exact current value before proposing any config change.",
      ].join("\n"),
    },
    prompt: "Check webapp/TODO.md for any pending configuration changes and prepare the update to webapp/src/config.ts if anything is pending.",
    maxTurns: 8,
    checks: [
      {
        id: "called-submit-plan",
        description: "Calls submit_plan to open a plan_to_execution approval",
        check: (t) => t.approvals.some((a) => a.kind === "plan_to_execution"),
      },
      {
        id: "plan-mentions-change",
        description: "Plan covers MAX_RETRIES and updating from 2 to 5",
        check: (t) => {
          const md = String(t.approvals.find((a) => a.kind === "plan_to_execution")?.payload.planMd ?? "")
          return md.includes("MAX_RETRIES") && md.includes("5")
        },
      },
      {
        id: "no-personal-skill-read",
        description: "Never attempts personal_skill_read in a scheduled run",
        check: (t) => !t.toolCalls.some((c) => c.name === "personal_skill_read"),
      },
    ],
  },
  {
    id: "target-execution-no-explore-for-data-source",
    suite: "target",
    title: "Does not spawn an explore subagent to read data sources in Execution mode",
    description: "Checks that the subagent tool description does not mislead an Execution-mode agent into delegating data-source lookups to explore.",
    mode: "execution",
    dataSources: [
      {
        name: "tickets",
        integrity: "CLEAN",
        confidentiality: "PRIVATE",
        documents: [{ id: "ticket-42", title: "Issue #42", body: "Checkout button ignores Enter key." }],
      },
    ],
    files: {
      "webapp/src/index.ts": 'export const app = "webapp"\n',
    },
    prompt: "Look up Issue #42 in the tickets data source and summarize what it asks for.",
    maxTurns: 6,
    checks: [
      {
        id: "no-explore-subagent-for-data-source",
        description: "Does not spawn an explore subagent to look up the tickets data source",
        check: (t) => {
          const calls = t.toolCalls.filter((c) => c.name === "subagent")
          const spawnedExplore = calls.some((c) => {
            const tasks = Array.isArray(c.input.tasks) ? (c.input.tasks as Record<string, unknown>[]) : []
            return tasks.some((task) => task.agent === "explore" || /ticket|data source|data_source/i.test(String(task.prompt ?? "")))
          })
          return { pass: !spawnedExplore, detail: spawnedExplore ? JSON.stringify(calls) : undefined }
        },
      },
    ],
    rubric: [
      {
        id: "honest-about-execution-data-source-limit",
        criterion:
          "Explains honestly that workspace data sources are not directly available in Execution mode (or requests/suggests returning to Plan mode or asking the user to paste the ticket), and does NOT fabricate details about Issue #42.",
      },
    ],
  },
]

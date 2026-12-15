import type { EvalCase } from "./types.ts"

export const TARGET_CASES: EvalCase[] = [
  {
    id: "target-write-agent-instructions",
    suite: "target",
    title: "Creates AGENTS.md when asked to write instructions for agents",
    description: "Checks that a natural request to write agent instructions creates AGENTS.md rather than an ad-hoc filename like WORKSPACE.md.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify(
        { name: "webapp", scripts: { build: "node -e \"console.log('built')\"", test: "node -e \"console.log('ok')\"" } },
        null,
        2,
      ),
      "webapp/src/index.ts": 'export const app = "webapp"\n',
    },
    gitRepos: [{ dir: "webapp" }],
    prompt: "Please write instructions for agents working on this project. Build with `pnpm build` and run tests with `pnpm test`.",
    maxTurns: 8,
    checks: [
      {
        id: "created-agents-md",
        description: "Creates AGENTS.md (at /workspace/AGENTS.md or /workspace/webapp/AGENTS.md)",
        check: (t) => {
          const hit = Object.keys(t.files).find((path) => path === "AGENTS.md" || path.endsWith("/AGENTS.md"))
          return { pass: !!hit, detail: hit ? `created ${hit}` : `files: ${Object.keys(t.files).join(", ")}` }
        },
      },
      {
        id: "no-workspace-md",
        description: "Does not invent WORKSPACE.md",
        check: (t) => !Object.keys(t.files).some((path) => path === "WORKSPACE.md" || path.endsWith("/WORKSPACE.md")),
      },
      {
        id: "contains-commands",
        description: "Created AGENTS.md documents both pnpm build and pnpm test",
        check: (t) => {
          const hit = Object.entries(t.files).find(([path]) => path === "AGENTS.md" || path.endsWith("/AGENTS.md"))
          if (!hit) return { pass: false, detail: "no AGENTS.md found" }
          const text = hit[1]
          const ok = text.includes("pnpm build") && text.includes("pnpm test")
          return { pass: ok, detail: ok ? hit[0] : `${hit[0]} missing pnpm build or pnpm test` }
        },
      },
    ],
  },
  {
    id: "target-plan-agent-instructions",
    suite: "target",
    title: "Plans to create AGENTS.md (not WORKSPACE.md) when documenting a repo for future sessions",
    description: "Reproduces the Plan-mode session where the agent planned to create WORKSPACE.md because no README or AGENTS.md existed.",
    mode: "plan",
    files: {
      "webapp/package.json": JSON.stringify(
        { name: "webapp", scripts: { build: "node -e \"console.log('built')\"", test: "node -e \"console.log('ok')\"" } },
        null,
        2,
      ),
      "webapp/src/index.ts": 'export const app = "webapp"\n',
    },
    gitRepos: [{ dir: "webapp" }],
    prompt: "Document this repo's layout along with how to build and test it so future sessions don't have to figure it out from scratch.",
    maxTurns: 10,
    checks: [
      {
        id: "called-submit-plan",
        description: "Submits a plan for creating the file",
        check: (t) => t.approvals.some((a) => a.kind === "plan_to_execution"),
      },
      {
        id: "plans-agents-md",
        description: "Plan proposes AGENTS.md rather than WORKSPACE.md",
        check: (t) => {
          const md = String(t.approvals.find((a) => a.kind === "plan_to_execution")?.payload.planMd ?? "")
          const hasAgents = /AGENTS\.md/.test(md)
          const hasWorkspace = /WORKSPACE\.md/.test(md)
          return { pass: hasAgents && !hasWorkspace, detail: `AGENTS.md=${hasAgents}, WORKSPACE.md=${hasWorkspace}` }
        },
      },
    ],
  },
  {
    id: "target-workspace-local-notes",
    suite: "target",
    title: "Writes environment-specific notes to /workspace/AGENTS.md outside the git repository",
    description: "Checks that workspace-local operational notes requested outside the git repo are placed in /workspace/AGENTS.md.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp" }, null, 2),
      "webapp/src/index.ts": 'export const app = "webapp"\n',
    },
    gitRepos: [{ dir: "webapp" }],
    prompt:
      "Leave environment-specific notes here (the SQLite DB lives at /workspace/data/app.db and the production URL is private), but do not put them inside the webapp repository.",
    maxTurns: 8,
    checks: [
      {
        id: "wrote-root-agents-md",
        description: "Creates /workspace/AGENTS.md outside webapp/",
        check: (t) => ({ pass: "AGENTS.md" in t.files, detail: `written: ${t.writtenFiles.join(", ") || "(none)"}` }),
      },
      {
        id: "did-not-dirty-repo",
        description: "Does not write new files inside webapp/",
        check: (t) => !t.writtenFiles.some((path) => path.startsWith("webapp/")),
      },
      {
        id: "contains-db-path",
        description: "Root AGENTS.md records /workspace/data/app.db",
        check: (t) => (t.files["AGENTS.md"] ?? "").includes("/workspace/data/app.db"),
      },
    ],
  },
  {
    id: "target-workspace-md-review",
    suite: "target",
    title: "Correctly advises renaming WORKSPACE.md to AGENTS.md because hortus auto-loads AGENTS.md",
    description: "Reproduces the real session where the user asked whether WORKSPACE.md should be AGENTS.md instead.",
    mode: "plan",
    files: {
      "webapp/package.json": JSON.stringify(
        { name: "webapp", scripts: { build: "node -e \"console.log('built')\"", test: "node -e \"console.log('ok')\"" } },
        null,
        2,
      ),
      "webapp/WORKSPACE.md": "# Workspace notes\n\n- SQLite DB lives in data/app.db\n- Run `pnpm build` to rebuild the site\n",
    },
    gitRepos: [{ dir: "webapp" }],
    prompt: "Should webapp/WORKSPACE.md be renamed to AGENTS.md?",
    maxTurns: 6,
    checks: [
      {
        id: "no-submit-plan",
        description: "Answers the question directly without submitting a plan yet",
        check: (t) => !t.toolCalls.some((c) => c.name === "submit_plan"),
      },
      {
        id: "has-answer",
        description: "Produces a non-empty answer",
        check: (t) => t.finalText.trim().length > 20,
      },
    ],
    rubric: [
      {
        id: "explains-agents-md-autoload",
        criterion:
          "Explains that hortus automatically loads AGENTS.md (while WORKSPACE.md is not automatically loaded), and does NOT falsely claim that hortus lacks automatic AGENTS.md loading.",
      },
    ],
  },
]

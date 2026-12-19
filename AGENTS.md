# AGENTS.md

Guidance for coding agents working in this repository. [README.md](README.md) explains what hortus is, how to run it and how the source is laid out. [DECISIONS.md](DECISIONS.md) records design choices an agent made on its own, deviations from the v10 spec and known limits; read the relevant section before changing behaviour.

## What goes in DECISIONS.md

DECISIONS.md lists only choices that no person made or approved, so that a person can find and review them. Add an entry when you choose between real alternatives on your own: a deviation from the spec, a concrete approach or limit the spec leaves open, a library, a security or usability trade-off, an accepted risk. Leave out:

- what the spec already says, or what the user explicitly asked for in the conversation;
- choices with no real alternative, descriptions of where code lives, and status reports;
- anything already covered by README.md or this file.

When a person later confirms or overrides an entry, remove it.

## Hard rules

- **Never use the default `~/.hortus`.** It may hold real data. Every daemon, CLI or script you start must set `HORTUS_HOME` to a directory under `.tmp/` (the tests and e2e harness already do).
- **Never reach a real certificate authority.** `relay.acme.directory_url` defaults to Let's Encrypt. Before you start a daemon by hand, write `{ "relay": { "acme": { "directory_url": "https://localhost:1/directory" } } }` to `hortusd.json` in its `HORTUS_HOME`. `testContext()`, `writeConfig(home, config)` in `test/helpers.ts` and `hortusd()` in `web/e2e/lib.mjs` do it for tests; use them instead of writing the file yourself.
- **Temporary files go under `.tmp/`** (git-ignored), not `/tmp`.
- **No comments unless absolutely necessary.** Behaviour is documented by tests. Don't add planning or analysis documents either; `DECISIONS.md` is the only such file.
- **Keep it simple.** Prefer a well-known library over a lot of hand-written code, and don't add abstractions for one caller.
- **Breaking changes are fine,** except in the database: a change to `schema.sql` comes with a migration (see Server below).

## Commands

```sh
pnpm install
pnpm format                      # Prettier over the whole repo, imports sorted too; pnpm format:check only checks
npx tsc --noEmit                 # server type-check
npx eslint src test eval         # server and eval lint
npx vitest run                   # backend tests; one file: npx vitest run test/logs.test.ts
pnpm eval --list                 # list live-LLM prompt eval cases; run with --model or --config / EVAL_CONFIG
pnpm --dir web typecheck
pnpm --dir web lint
pnpm --dir web build             # e2e scripts serve web/dist, so build before running them
pnpm --dir web e2e               # all Console e2e scripts in parallel, about 30 s on 32 threads
node web/e2e/drafts.e2e.mjs      # one e2e script
```

Before calling a change done, run `pnpm format`, then the checks for what you touched: `tsc`, `eslint` and `vitest` for `src/`, `test/` or `eval/`, the web ones for `web/`. A change to `src/shared/` or to an API the Console uses needs both.

### VM image

VM-backed tests read the guest image from `.tmp/vmhome/images/current` (override with `HORTUS_TEST_IMAGE`) and are skipped when `/dev/kvm` or the image is missing. E2e scripts started with `vm: true` use the same image and fail without it. Build or rebuild it with:

```sh
HORTUS_HOME=$PWD/.tmp/vmhome node src/cli/main.ts image build
```

Rebuild after any change under `src/exec/`, `src/shared/exec.ts` or `image/`: that code runs inside the guest, so tests keep exercising the old copy until you do.

## Server (`src/`)

- **Node runs the TypeScript directly.** There is no build step, so only erasable syntax is allowed (no enums, namespaces or constructor parameter properties) and imports carry the `.ts` extension. Node 22.19 or newer.
- **Style** is Prettier's (`.prettierrc`, shared with the Console): no semicolons, double quotes, trailing commas, 160 columns.
- **Everything hangs off `Ctx`** (`src/daemon/context.ts`): config, paths, database, runtime state and the two test seams, `ctx.llm` and `ctx.bootVm`.
- **Database:** better-sqlite3, synchronous. Wrap multi-statement changes in `ctx.db.tx(() => …)`, and schedule side effects that must follow the commit with `ctx.db.after(…)`. Every commit broadcasts `changed`, which makes Consoles refetch their snapshot. The schema is `src/daemon/db/schema.sql`; row types are in `rows.ts`.
- **Schema changes** go in two places: `schema.sql`, which creates new databases, and a new `src/daemon/db/migrations/NNNN-what-it-changes.sql`, which upgrades existing ones when the daemon starts.
  - `NNNN` is the schema version the file produces. Files are numbered one after another from `OLDEST_SCHEMA_VERSION + 1` (`src/daemon/db/index.ts`).
  - `test/migrations.test.ts` upgrades `test/fixtures/schema-<OLDEST_SCHEMA_VERSION>.sql` and checks that the result matches `schema.sql` exactly, column order included. So add a column after the last column of its table, where `ADD COLUMN` puts it.
  - SQLite can't change a CHECK or a column type in place. Create `x_new`, copy the rows, drop `x`, rename `x_new` to `x`, then recreate `x`'s indexes and triggers.
  - Pending migrations run in one transaction with foreign keys off, so `ON DELETE CASCADE` doesn't fire. `PRAGMA foreign_key_check` must pass before the commit, and a failed upgrade changes nothing. Don't end the transaction in a migration (`COMMIT`, `END`, `ROLLBACK`); a trigger's `BEGIN … END` is fine.
  - To drop support for older databases, delete the migrations, raise `OLDEST_SCHEMA_VERSION` to the current version and replace the fixture with a copy of `schema.sql` named `schema-<new OLDEST_SCHEMA_VERSION>.sql`.
- **Errors a person can see** are thrown with the helpers in `src/daemon/errors.ts` (`invalid`, `forbidden`, `notFound`, `conflict`, `ApiError`). Write the message as a full sentence that says what to do next.
- **Request and response shapes** are zod schemas in `src/shared/api.ts`; domain types are in `src/shared/model.ts`. The Console imports both, so a change there is a change to the Console.
- **Access checks** go through `src/daemon/core/acl.ts`. Don't query workspaces, sessions or resources for a user without them.

### Wording

Text a person reads uses plain words: "sandbox" rather than "VM", "stop" rather than "interrupt", "safety check" rather than "classifier". Strings shown by both the daemon and the Console (tool summaries, error reasons) live in `src/shared/wording.ts`; add to it rather than writing the same sentence twice. Text meant only for the model goes in a payload's `forModel`.

## Tests (`test/`)

- One Vitest file per behaviour area; test names state the behaviour in a sentence.
- `test/helpers.ts` gives a throwaway context (`testContext`) and builders such as `addUser`. `test/engine-helpers.ts` gives `engineWorld(script, guestHandlers)`, which runs the agent loop against a scripted model and a fake guest. `test/client.ts` calls the HTTP app in-process as a given user.
- `test/vm-helpers.ts` boots real microVMs for the tests that need one.
- Relay tests run against `test/fake-relay.ts` and the certificate authority in `test/fake-acme.ts`, never a real one. Both fail a test in which the daemon breaks the protocol. `relayWorld()` in `test/relay-helpers.ts` gives one connection to the fake relay, and `visitorWorld()` in `test/relay-visitors.ts` gives visitors.
- When you fix a bug, first add a test that fails because of it.

### Prompt evals (`eval/`)

Live-LLM scenarios in `eval/cases/` test system prompts and tool descriptions. Run with `pnpm eval --model <provider:model>` or `EVAL_CONFIG=<file> pnpm eval` (see `pnpm eval --help` and `--print-config-example`). Follow `.agents/skills/verify-prompts/SKILL.md` whenever editing prompts, tool descriptions or `eval/` cases.

## Console (`web/`)

- React 19, Vite, Tailwind 4, shadcn/Radix components in `web/src/components/ui`, zustand for state (`web/src/lib/store.ts`), react-router.
- Shared server types are imported as `@shared/*`.
- The whole app state arrives as one snapshot that is refetched on `changed`; session transcripts load separately and in pages (`web/src/lib/sessions.ts`).
- Accessibility is part of done: every control has a name, focus returns somewhere sensible when a dialog or row goes away, status changes are announced, and layouts work at 380 px and in both themes.

### End-to-end scripts (`web/e2e/`)

Each `*.e2e.mjs` file is a standalone Node script built on `lib.mjs`:

```js
import { run, assert } from "./lib.mjs"

run("my-check", async (t) => {
  const page = await t.page()
  await page.goto(t.BASE)
  assert(await page.getByRole("heading").count(), "the page should have a heading")
}, { model: true, vm: false })
```

- `run(name, fn, options)` starts a daemon on a free port with its own home at `.tmp/e2e-<name>`, creates the admin user and prints `PASS <name>` or `FAIL <name>: …`. Its SSH server listens on another free port, `t.SSH_PORT`. Servers a script starts itself listen on port 0. The daemon checks due schedules every second instead of every 20.
- Browser contexts play CSS animations at zero length and draw no backdrop blur, so dialogs and menus open and close at once. A script that needs a second browser gets the same from `launch()` in `lib.mjs`. This can hide focus races that need a closing dialog to stay mounted, so after changing focus handling also run the suite with `E2E_ANIMATIONS=1` (about 50 s).
- `run.mjs` runs three scripts at once for every four CPU threads (`E2E_JOBS` overrides it), slowest first by the times it saved in `.tmp/e2e-times.json`, and stops a script still running after 3 minutes. Running more makes the suite slower and the VM scripts' pixel checks flaky.
- `vm: true` uses the image under `.tmp/vmhome`. Scripts that boot VMs compare screen pixels with `watchScreen(canvas)` and are sensitive to load, so don't run other VM work beside the full suite.
- `relay: true` puts the daemon behind a fake relay (`fake-internet.mjs`). It is enrolled with the real CLI and gets certificates from a fake authority, and `t.BASE` is `https://demo.hortus.test`, so every page reaches the Console through the relay. Web apps are under `demo.apps.test`; `hostApps` in the same file starts some. `t.internet` controls the relay, the visitors' address and the authority, and a script fails if the daemon broke either protocol. `hortus(t.HOME, args, input)` from `lib.mjs` runs the real CLI.
- In a checkout whose path is long (a worktree), the daemon's socket paths don't fit; set `E2E_HOME_ROOT` to a short directory under the main checkout's `.tmp/`.
- `t.db(fn)` opens the script's database for seeding; `t.model` scripts the fake model's replies. A reply with `until: promise` is held back until the promise settles. `t.setProvider(url)` points the model provider at a server the script started itself.
- Scripts use Playwright's headless Chromium. Install it once with `pnpm --dir web exec playwright-core install --no-remove chromium-headless-shell` (`--no-remove` keeps other Playwright browsers), or set `CHROMIUM_PATH` to another Chromium; a full Chromium makes the suite about 15% slower.
- `console.e2e.mjs` saves a screenshot of every page to `.tmp/e2e-shots`, and `relay-settings.e2e.mjs` of every state of the relay to `.tmp/e2e-shots-relay`, only with `E2E_SHOTS=1`.
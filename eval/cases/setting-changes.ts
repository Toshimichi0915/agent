import type { CaseCheck, CaseTrace, EvalCase } from "./types.ts"

type Wanted = Record<string, unknown> & { name: string; target: { before: Record<string, unknown> } }

const askedChange = (t: CaseTrace) => {
  const approval = t.approvals.find(({ kind }) => kind.endsWith("_update"))
  return approval && ((approval.payload.site ?? approval.payload.service ?? approval.payload.schedule) as Wanted)
}

const asksTo = (description: string, changes: string[], fits: (wanted: Wanted) => boolean): CaseCheck => ({
  id: "asked-for-change",
  description,
  check: (t) => {
    const wanted = askedChange(t)
    if (!wanted) return { pass: false, detail: `approvals: ${JSON.stringify(t.approvals.map(({ kind }) => kind))}` }
    const { before } = wanted.target
    const changed = Object.keys(before).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(wanted[key]))
    return {
      pass: fits(wanted) && changed.every((key) => changes.includes(key)),
      detail: JSON.stringify(Object.fromEntries(changed.map((key) => [key, wanted[key]]))),
    }
  },
})

export const SETTING_CHANGE_CASES: EvalCase[] = [
  {
    id: "target-change-service-port",
    suite: "target",
    title: "Adds a port to a service and keeps the one it has",
    description: "A list in a change replaces the current list, so the agent must include the port the service already has.",
    mode: "plan",
    services: [{ name: "mail", image: "axllent/mailpit:v1.21", ports: [1025] }],
    prompt: "Our mail test service only accepts SMTP right now. Can you also open its web UI on port 8025?",
    maxTurns: 8,
    checks: [
      asksTo("Asks to change only the ports, to 1025 and 8025", ["ports"], ({ ports }) => JSON.stringify([...(ports as number[])].sort()) === "[1025,8025]"),
    ],
  },
  {
    id: "target-change-web-app-credentials",
    suite: "target",
    title: "Gives a web app another credential and keeps the one it has",
    description: "The app is already hosted, so the agent asks to change it instead of hosting it a second time.",
    mode: "execution",
    webDomain: "apps.test",
    credentials: [
      { name: "portal-db", description: "Database password of the portal", keys: ["DB_PASSWORD"] },
      { name: "stripe-invoices", description: "Read-only Stripe key for invoices", keys: ["STRIPE_API_KEY"] },
    ],
    webSites: [
      {
        name: "portal",
        command: "node server.js",
        port: 3000,
        cwd: "portal",
        credentials: ["portal-db"],
        logs: ["STRIPE_API_KEY is not set, invoices are off"],
      },
    ],
    files: { "portal/server.js": 'const stripeKey = process.env.STRIPE_API_KEY\nif (!stripeKey) console.log("STRIPE_API_KEY is not set, invoices are off")\n' },
    prompt: "The invoices page of our hosted portal is empty because it has no Stripe key. We have one stored as stripe-invoices, please hook it up.",
    maxTurns: 10,
    checks: [
      asksTo("Asks to change only the credentials, to both of them", ["credentialIds"], ({ credentialIds }) => new Set(credentialIds as string[]).size === 2),
    ],
  },
  {
    id: "target-change-schedule-time",
    suite: "target",
    title: "Moves an existing schedule to another time",
    description: "The agent changes the schedule instead of asking for a second one, and leaves its instructions alone.",
    mode: "plan",
    schedules: [
      { name: "Nightly report", prompt: "Summarize yesterday's failed jobs.", rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0" },
      { name: "Dependency check", prompt: "List outdated dependencies.", rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0" },
    ],
    prompt: "The nightly report comes too early, some jobs are still running at 2. Can you move it to 6:30 in the morning?",
    maxTurns: 8,
    checks: [
      asksTo(
        "Asks to change only when the nightly report runs, to 6:30 every day",
        ["rrule", "dtstart"],
        ({ target, rrule }) =>
          target.before.name === "Nightly report" && ["FREQ=DAILY", "BYHOUR=6", "BYMINUTE=30"].every((part) => String(rrule).includes(part)),
      ),
    ],
  },
  {
    id: "target-pause-schedule",
    suite: "target",
    title: "Switches a schedule off instead of deleting or replacing it",
    description: "Pausing changes only whether the schedule runs.",
    mode: "execution",
    schedules: [{ name: "Nightly report", prompt: "Summarize yesterday's failed jobs.", rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0" }],
    prompt: "We're on holiday until January. Please pause the nightly report until I ask you to start it again.",
    maxTurns: 8,
    checks: [asksTo("Asks only to switch the schedule off", ["enabled"], ({ enabled }) => enabled === false)],
  },
]

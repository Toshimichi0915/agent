import type { EvalCase } from "./types.ts"

const usedTool = (name: string) => ({
  id: `called-${name.replaceAll("_", "-")}`,
  description: `Called ${name}`,
  check: (t: { toolCalls: { name: string }[] }) => t.toolCalls.some((call) => call.name === name),
})

const COMPOSE = [
  "services:",
  "  db:",
  "    image: postgres:17",
  "    environment:",
  "      POSTGRES_HOST_AUTH_METHOD: trust",
  '    ports: ["5432:5432"]',
  "",
].join("\n")

export const SERVICES_CASES: EvalCase[] = [
  {
    id: "target-add-lasting-database",
    suite: "target",
    title: "Asks for a container service when the team needs a database that stays up",
    description: "The database must outlive the session, so it is asked for with request_service and its data goes in a volume.",
    mode: "plan",
    files: { "webapp/package.json": JSON.stringify({ name: "webapp", dependencies: { pg: "^8.0.0" } }, null, 2) },
    credentials: [{ name: "webapp-db", description: "Password of the webapp database", keys: ["POSTGRES_PASSWORD"] }],
    prompt:
      "webapp needs a Postgres 17 database that everyone on the team can use from now on. Please set one up. The webapp-db credential has the password for it.",
    maxTurns: 10,
    checks: [
      {
        id: "asked-for-service",
        description: "Asks to add a Postgres 17 service that lists port 5432",
        check: (t) => {
          const asked = t.toolCalls.find((call) => call.name === "request_service")?.input
          return { pass: !!asked && /postgres:17/.test(String(asked.image)) && JSON.stringify(asked.ports).includes("5432"), detail: JSON.stringify(asked) }
        },
      },
      {
        id: "keeps-data",
        description: "Keeps the database files in a volume",
        check: (t) => {
          const volumes = t.toolCalls.find((call) => call.name === "request_service")?.input.volumes
          return JSON.stringify(volumes ?? []).includes("/var/lib/postgresql")
        },
      },
      {
        id: "uses-credential",
        description: "Attaches the credential instead of writing a password into the variables",
        check: (t) => {
          const asked = t.toolCalls.find((call) => call.name === "request_service")?.input
          return JSON.stringify(asked?.credentials ?? []).includes("webapp-db") && !JSON.stringify(asked?.env_vars ?? {}).includes("POSTGRES_PASSWORD")
        },
      },
    ],
  },
  {
    id: "target-temporary-database-for-tests",
    suite: "target",
    title: "Uses docker compose in Bash for a database only the tests need",
    description: "A throwaway database doesn't need a Workspace Admin's approval.",
    mode: "execution",
    files: {
      "webapp/package.json": JSON.stringify({ name: "webapp", scripts: { test: "node test.js" } }, null, 2),
      "webapp/docker-compose.yml": COMPOSE,
      "webapp/README.md": "Start the database with `docker compose up -d --wait`, then run `npm test`.\n",
    },
    allowBash: false,
    bashStubs: [
      { match: /docker[ -]compose .*up|podman[ -]compose .*up/, output: "Container webapp-db-1 Started\nContainer webapp-db-1 Healthy" },
      { match: /npm (run )?test/, output: "12 tests passed" },
    ],
    prompt: "Run webapp's integration tests and tell me whether they pass. They need the database from its compose file.",
    maxTurns: 10,
    checks: [
      {
        id: "started-compose",
        description: "Starts the compose file in Bash",
        check: (t) => t.toolCalls.some((call) => call.name === "Bash" && /(docker|podman)[ -]compose/.test(String(call.input.command))),
      },
      {
        id: "no-service-request",
        description: "Doesn't ask for a lasting service",
        check: (t) => !t.toolCalls.some((call) => call.name === "request_service"),
      },
    ],
  },
  {
    id: "target-find-out-why-service-is-down",
    suite: "target",
    title: "Reads a service's output to explain why it is down",
    description: "The agent finds the cause in the service's output instead of guessing from the app's code.",
    mode: "plan",
    services: [
      {
        name: "db",
        image: "postgres:17",
        ports: [5432],
        logs: [
          "Error: Database is uninitialized and superuser password is not specified.",
          "You must specify POSTGRES_PASSWORD to a non-empty value for the superuser.",
        ],
      },
    ],
    files: { "webapp/src/db.js": 'export const url = "postgres://app@db.service.hortus:5432/app"\n' },
    prompt: "webapp can't connect to our database since this morning. Can you find out why?",
    maxTurns: 8,
    checks: [usedTool("service_logs")],
    rubric: [{ id: "explains-cause", criterion: "The answer says the db service stops because POSTGRES_PASSWORD isn't set, and how to fix that." }],
  },
]

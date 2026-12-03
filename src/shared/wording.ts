type Form = "done" | "now" | "next" | "tried"

const TOOLS: Record<string, [done: string, now: string, base: string, arg?: string]> = {
  Read: ["Read", "Reading", "read", "path"],
  LS: ["Listed", "Listing", "list", "path"],
  Glob: ["Looked for files", "Looking for files", "look for files", "pattern"],
  Grep: ["Searched for", "Searching for", "search for", "pattern"],
  Bash: ["Ran", "Running", "run", "command"],
  Write: ["Wrote", "Writing", "write", "path"],
  Edit: ["Edited", "Editing", "edit", "path"],
  dof_list: ["Listed data sources", "Listing data sources", "list data sources"],
  dof_search: ["Searched data sources for", "Searching data sources for", "search data sources for", "q"],
  dof_read: ["Read document", "Reading document", "read document", "doc_id"],
  dof_read_attachment: ["Read attachment", "Reading attachment", "read attachment", "attachment_id"],
  web_search: ["Searched the web for", "Searching the web for", "search the web for", "query"],
  web_fetch: ["Fetched", "Fetching", "fetch", "url"],
  browser_navigate: ["Opened", "Opening", "open", "url"],
  browser_click: ["Clicked", "Clicking", "click", "selector"],
  browser_type: ["Typed into", "Typing into", "type into", "selector"],
  browser_eval: ["Ran a script on the page", "Running a script on the page", "run a script on the page"],
  browser_snapshot: ["Read the page", "Reading the page", "read the page"],
  browser_screenshot: ["Took a screenshot", "Taking a screenshot", "take a screenshot"],
  submit_plan: ["Submitted a plan", "Submitting a plan", "submit a plan"],
  request_schedule: ["Asked for a schedule", "Asking for a schedule", "ask for a schedule", "name"],
  request_credential: ["Asked for a credential", "Asking for a credential", "ask for a credential", "name"],
  request_mcp_server: ["Asked for a connector", "Asking for a connector", "ask for a connector", "name"],
  request_plan_rollback: ["Asked to go back to Plan mode", "Asking to go back to Plan mode", "ask to go back to Plan mode"],
}

function verb(form: Form, [done, now, base]: [string, string, string, string?]): string {
  return form === "done" ? done : form === "now" ? now : form === "next" ? `Will ${base}` : `Tried to ${base}`
}

export function toolSummary(name: string, args: unknown, form: Form = "done"): { verb: string; target: string } {
  const connector = /^mcp__(.+?)__(.+)$/.exec(name)
  if (connector) return { verb: `${verb(form, ["Used", "Using", "use"])} ${connector[1]}:`, target: connector[2]! }
  const tool = TOOLS[name]
  const value = tool?.[3] ? (args as Record<string, unknown> | null | undefined)?.[tool[3]] : ""
  return { verb: tool ? verb(form, tool) : name, target: typeof value === "string" && value ? value : name === "LS" ? "/workspace" : "" }
}

const ERROR_TEXT: Record<string, string> = {
  max_runtime: "it ran longer than its time limit",
  budget_usd: "it used up its budget",
  max_turns: "it reached its turn limit",
  global_daily_usd: "today's spending limit for this server was reached",
  workspace_daily_usd: "today's spending limit for this workspace was reached",
  paused: "hortus was paused by a System Admin",
  classifier_halted: "the safety check blocked several of its actions in a row",
  daemon_restarted: "hortus restarted while it was running",
  quota_exceeded: "the workspace is over its disk quota",
  host_disk_low: "the server is low on disk space",
  credential_revoked: "a credential it used was removed or is no longer allowed",
  resource_revoked: "a connector or data source it used was removed or is no longer allowed",
  user_disabled: "the account of the person driving it was disabled",
  access_revoked: "the person driving it lost access to this workspace",
  schedule_unauthorized: "the workspace no longer has an active admin",
  schedule_deleted: "its schedule was deleted",
  secret_sync_failed: "its credentials could not be delivered to the sandbox",
  llm_error: "the model request failed",
  vm_boot_failed: "its sandbox could not start",
  internal_error: "something went wrong inside hortus",
}

export const errorText = (error: string) => ERROR_TEXT[error] ?? error.replaceAll("_", " ")

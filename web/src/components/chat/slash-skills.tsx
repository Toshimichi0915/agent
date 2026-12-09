import { cn } from "cn"
import { AlertTriangleIcon, SparklesIcon, UserIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { leadingSlashes, MAX_SKILL_ARGS, MAX_SKILLS_PER_MESSAGE, resolveSlash } from "@shared/skills"
import { SkillPreviewSheet } from "@/components/skills"
import { plural } from "@/lib/format"
import { brokenSkills, skillLocation, useWorkspaceSkills } from "@/lib/skills"
import type { DiscoveredSkill, Workspace } from "@/lib/types"

const ACTIVE_TOKEN = /^(\s*(?:\/\S+[ \t]+)*)\/([a-z0-9._:-]*)$/i
const bytes = (text: string) => new TextEncoder().encode(text).length

export function useSlashSkills({
  workspace,
  cwd,
  text,
  setText,
  area,
  disabled,
  resetKey,
  planMode,
  placement = "above",
  enterSendsExactMatch = false,
}: {
  workspace: Workspace
  cwd: string
  text: string
  setText: (text: string) => void
  area: React.RefObject<HTMLTextAreaElement | null>
  disabled?: boolean
  resetKey?: string
  planMode?: boolean
  placement?: "above" | "inline"
  enterSendsExactMatch?: boolean
}) {
  const [caret, setCaret] = React.useState<number | null>(null)
  const [activeIdx, setActiveIdx] = React.useState(0)
  const [dismissed, setDismissed] = React.useState<string | null>(null)
  const [preview, setPreview] = React.useState<DiscoveredSkill | null>(null)
  const listId = React.useId()

  const slashed = !disabled && text.trimStart().startsWith("/")
  const [wanted, setWanted] = React.useState(false)
  const view = useWorkspaceSkills(wanted ? workspace.id : null, cwd, { live: false })
  const load = React.useEffectEvent(() => (wanted ? view.reload() : setWanted(true)))
  React.useEffect(() => {
    if (slashed) load()
  }, [slashed, cwd])
  const skills = React.useMemo(() => view.data?.skills ?? [], [view.data])
  const broken = React.useMemo(() => brokenSkills(view.data), [view.data])
  const invocable = React.useMemo(() => skills.filter((s) => s.userInvocable), [skills])

  React.useEffect(() => {
    setDismissed(null)
    setPreview(null)
  }, [resetKey])

  const active = React.useMemo(() => {
    if (disabled || caret === null || !view.data) return null
    const before = text.slice(0, caret)
    const after = text.slice(caret)
    if (after && !/^\s/.test(after)) return null
    const m = ACTIVE_TOKEN.exec(before)
    if (!m) return null
    const earlier = leadingSlashes(m[1]!).tokens
    if (earlier.length >= MAX_SKILLS_PER_MESSAGE) return null
    const resolved = resolveSlash(skills, broken, m[1]!)
    if (resolved.error || resolved.chosen.length !== earlier.length) return null
    const start = m[1]!.length
    return {
      start,
      end: caret,
      typed: m[2]!,
      query: m[2]!.toLowerCase(),
      key: `${start}:${earlier.join(" ")}`,
      used: resolved.chosen.map((s) => s.prefixedHandle),
    }
  }, [text, caret, disabled, view.data, skills, broken])

  const options = React.useMemo(() => {
    if (!active) return []
    const q = active.query
    const pool = invocable.filter((s) => !active.used.includes(s.prefixedHandle))
    const exact = q ? pool.filter((s) => s.handle === q || s.name === q || s.prefixedHandle === q) : []
    const starts = pool.filter((s) => !exact.includes(s) && (s.handle.startsWith(q) || s.name.startsWith(q) || s.prefixedHandle.startsWith(q)))
    const contains = q ? pool.filter((s) => !exact.includes(s) && !starts.includes(s) && `${s.handle} ${s.description}`.toLowerCase().includes(q)) : []
    return [...exact, ...starts, ...contains]
  }, [active, invocable])

  const open = !!active && dismissed !== active.key
  const showList = open && (options.length > 0 || active.query === "")

  React.useEffect(() => setActiveIdx(0), [active?.query, active?.key])
  React.useEffect(() => {
    if (!active) setDismissed(null)
  }, [active])
  React.useEffect(() => {
    if (showList) document.getElementById(`${listId}-opt-${activeIdx}`)?.scrollIntoView({ block: "nearest" })
  }, [showList, activeIdx, listId])

  const syncCaret = () => setCaret(area.current?.selectionStart ?? null)

  const place = (next: string, pos: number) => {
    setText(next)
    requestAnimationFrame(() => {
      area.current?.focus()
      area.current?.setSelectionRange(pos, pos)
      setCaret(pos)
    })
  }

  const pick = (s: DiscoveredSkill) => {
    if (!active) return
    const rest = text.slice(active.end)
    const insert = `/${s.handle}${/^\s/.test(rest) ? "" : " "}`
    place(text.slice(0, active.start) + insert + rest, active.start + insert.length + (/^\s/.test(rest) ? 1 : 0))
  }

  const insertSlash = () => {
    const resolved = resolveSlash(skills, broken, text)
    const ranges = leadingSlashes(text).ranges.slice(0, resolved.chosen.length)
    const at = ranges.at(-1)?.[1] ?? 0
    const head = text.slice(0, at)
    const tail = text.slice(at).replace(/^[ \t]+/, "")
    const sep = head && !/\s$/.test(head) ? " " : ""
    setDismissed(null)
    place(`${head}${sep}/${tail ? ` ${tail}` : ""}`, head.length + sep.length + 1)
  }

  const feedback = React.useMemo(() => {
    if (!slashed || !view.data || !leadingSlashes(text).tokens.length) return null
    const r = resolveSlash(skills, broken, text)
    return {
      matched: r.chosen,
      error: r.error?.message ?? null,
      ambiguous: r.error?.handles ? { index: r.error.index, handles: r.error.handles } : null,
      plainText: r.plain ?? null,
      argsTooLong: r.chosen.length === 1 && bytes(r.args) > MAX_SKILL_ARGS,
    }
  }, [slashed, view.data, text, skills, broken])

  const chooseAmbiguous = (index: number, handle: string) => {
    const range = leadingSlashes(text).ranges[index]
    if (!range) return
    const replaced = `/${handle}${/\s$/.test(text.slice(range[0], range[1])) ? " " : ""}`
    const next = `${text.slice(0, range[0])}${replaced}${text.slice(range[1])}`
    place(next, next.length)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!showList || e.nativeEvent.isComposing) return false
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const n = options.length
      if (n) setActiveIdx((i) => (e.key === "ArrowDown" ? (i + 1) % n : (i - 1 + n) % n))
      return true
    }
    if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
      const s = options[activeIdx]
      if (!s) return false
      const typedInFull = active && (active.typed === s.handle || active.typed === s.prefixedHandle)
      if (e.key === "Enter" && enterSendsExactMatch && typedInFull && !text.slice(active.end).trim()) return false
      e.preventDefault()
      pick(s)
      return true
    }
    if (e.key === "Escape" && active) {
      e.preventDefault()
      e.stopPropagation()
      setDismissed(active.key)
      return true
    }
    return false
  }

  const closeListOnEscape = React.useRef<() => boolean>(() => false)
  React.useEffect(() => {
    closeListOnEscape.current = () => {
      if (!showList || !active) return false
      setDismissed(active.key)
      return true
    }
  })
  React.useEffect(() => {
    const onWindowKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && e.target === area.current && closeListOnEscape.current()) e.preventDefault()
    }
    window.addEventListener("keydown", onWindowKeyDown, true)
    return () => window.removeEventListener("keydown", onWindowKeyDown, true)
  }, [area])

  const activeId = showList && options[activeIdx] ? `${listId}-opt-${activeIdx}` : undefined
  const textareaProps = {
    "aria-autocomplete": "list" as const,
    "aria-controls": showList && options.length ? listId : undefined,
    "aria-activedescendant": activeId,
    onSelect: syncCaret,
    onKeyUp: syncCaret,
    onClick: syncCaret,
    onFocus: syncCaret,
    onBlur: () => requestAnimationFrame(() => document.activeElement !== area.current && !preview && setCaret(null)),
  }

  const list = showList ? (
    <div
      className={cn(
        "overflow-hidden rounded-2xl border bg-popover text-popover-foreground",
        placement === "above" ? "absolute right-0 bottom-full left-0 z-30 mb-2 shadow-lg" : "mt-1",
      )}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
        <span>Skills</span>
        <span className="hidden sm:inline" aria-hidden>
          ↑↓ to move · Enter to choose · Esc to close
        </span>
      </div>
      {options.length === 0 ? (
        <p className="px-3.5 py-5 text-center text-xs text-muted-foreground">
          No skills here yet.{" "}
          <Link to="/settings/instructions" className="underline underline-offset-2">
            Create a personal skill
          </Link>
        </p>
      ) : (
        <div id={listId} role="listbox" aria-label="Skills" className="max-h-64 overflow-y-auto py-1 max-sm:max-h-40">
          {options.map((s, idx) => (
            <div
              key={s.prefixedHandle}
              id={`${listId}-opt-${idx}`}
              role="option"
              aria-selected={idx === activeIdx}
              onMouseEnter={() => setActiveIdx(idx)}
              onClick={() => pick(s)}
              className={cn("flex cursor-pointer items-start gap-2.5 px-3 py-1.5", idx === activeIdx && "bg-muted")}
            >
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground [&_svg]:size-3.5">
                {s.source === "personal" ? <UserIcon /> : <SparklesIcon />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-baseline gap-x-1.5">
                  <span className="font-mono text-[0.8125rem] font-medium">/{s.handle}</span>
                  {s.argumentHint && <span className="font-mono text-[0.6875rem] text-muted-foreground">{s.argumentHint}</span>}
                  <span className="text-[0.6875rem] text-muted-foreground">{skillLocation(s)}</span>
                </span>
                <span className="line-clamp-1 text-xs text-muted-foreground">{s.description || "No description"}</span>
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {planMode ? "Plan mode only reads. A skill that changes files proposes a plan first." : `Up to ${MAX_SKILLS_PER_MESSAGE} skills per message.`}
        </span>
        <span className="flex items-center gap-3">
          <Link to="/settings/instructions" className="underline-offset-2 hover:text-foreground hover:underline">
            Your skills
          </Link>
          <Link to={`/w/${workspace.id}/instructions`} className="underline-offset-2 hover:text-foreground hover:underline">
            Workspace skills
          </Link>
        </span>
      </div>
    </div>
  ) : null

  const line =
    feedback && !showList ? (
      <div className="flex flex-wrap items-center gap-1.5 px-4 pb-1.5 text-xs" data-slash-feedback>
        {feedback.matched.map((s) => (
          <button
            key={s.prefixedHandle}
            type="button"
            onClick={() => setPreview(s)}
            className="inline-flex items-center gap-1 rounded-full border bg-muted/60 px-2 py-0.5 text-[0.6875rem] outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`Starts /${s.handle}. Preview it`}
          >
            {s.source === "personal" ? <UserIcon className="size-3 text-muted-foreground" /> : <SparklesIcon className="size-3 text-muted-foreground" />}
            <span>Starts</span>
            <span className="font-mono font-medium">/{s.handle}</span>
          </button>
        ))}
        {feedback.matched.length > 1 && !feedback.error && (
          <span className="text-muted-foreground">
            With more than one skill, none of them gets input; the rest of your message is sent as a normal message.
          </span>
        )}
        {feedback.argsTooLong && (
          <span className="text-muted-foreground">
            The text after the skill is longer than 4 KB. The skill gets the first 4 KB, and the agent sees your whole message.
          </span>
        )}
        {feedback.plainText && (
          <span className="text-muted-foreground">
            No skill is called <span className="font-mono">/{feedback.plainText}</span>, so it&apos;s sent as plain text.
          </span>
        )}
        {feedback.error && (
          <div className="flex w-full flex-col gap-1.5 text-amber-800 dark:text-amber-300">
            <p className="flex items-start gap-1.5">
              <AlertTriangleIcon className="mt-px size-3.5 shrink-0" aria-hidden />
              <span>{feedback.error}</span>
            </p>
            {feedback.ambiguous && (
              <div className="flex flex-wrap gap-1.5 pl-5">
                {feedback.ambiguous.handles.map((handle) => (
                  <button
                    key={handle}
                    type="button"
                    onClick={() => chooseAmbiguous(feedback.ambiguous!.index, handle)}
                    aria-label={`Use /${handle}`}
                    className="rounded-md border border-amber-600/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[0.6875rem] outline-none hover:bg-amber-500/20 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    /{handle}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    ) : null

  const summary = showList
    ? options.length
      ? `${plural(options.length, "skill")} available. Use the up and down arrows to choose, Enter to insert.`
      : "No skills available."
    : !feedback
      ? ""
      : (feedback.error ??
        (feedback.plainText
          ? `No skill is called /${feedback.plainText}, so it's sent as plain text.`
          : feedback.matched.length
            ? `Starts ${feedback.matched.map((s) => `/${s.handle}`).join(" and ")}.`
            : ""))

  return {
    list: (
      <>
        {list}
        <span className="sr-only" role="status">
          {summary}
        </span>
      </>
    ),
    line,
    sheet: <SkillPreviewSheet skill={preview} workspace={workspace} onClose={() => setPreview(null)} />,
    textareaProps,
    onKeyDown,
    insertSlash,
    syncCaret,
    open: showList,
    blockingError: feedback?.error ?? null,
  }
}

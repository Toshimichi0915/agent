import { cn } from "cn"
import { ExternalLinkIcon } from "lucide-react"
import * as React from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"

import { CopyButton } from "@/components/shared"
import { confirm } from "@/lib/store"

export async function openExternal(
  href: string,
  note = "Links in the agent's replies can come from content it read. Check the address before you continue.",
): Promise<void> {
  const confirmed = await confirm({
    title: "Open external link?",
    description: (
      <>
        <p>
          You are about to leave hortus and open <span className="font-medium text-foreground">{URL.canParse(href) ? new URL(href).host : href}</span>.
        </p>
        <p className="rounded-md bg-muted px-2 py-1.5 font-mono text-xs break-all text-foreground">{href}</p>
        <p>{note}</p>
      </>
    ),
    confirmText: "Open link",
  })
  if (confirmed) window.open(href, "_blank", "noopener,noreferrer")
}

function nodeText(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join("")
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return nodeText(node.props.children)
  return ""
}

const bare = (url: string) =>
  url
    .trim()
    .replace(/^(https?:\/\/|mailto:)/i, "")
    .replace(/\/$/, "")

function heading(level: number, base: number) {
  const Tag = `h${Math.min(6, base + level - 1)}` as "h2"
  return function MarkdownHeading({ children, className }: { children?: React.ReactNode; className?: string }) {
    return (
      <Tag data-md-h={level} className={className}>
        {children}
      </Tag>
    )
  }
}

export const Markdown = React.memo(function Markdown({ children, className, headingBase = 2 }: { children: string; className?: string; headingBase?: number }) {
  return (
    <div className={cn("md", className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          h1: heading(1, headingBase),
          h2: heading(2, headingBase),
          h3: heading(3, headingBase),
          h4: heading(4, headingBase),
          a({ href, children: label }) {
            const target = href && !href.startsWith("#") && bare(nodeText(label)) !== bare(href) && <span className="break-all"> ({href})</span>
            if (!href || !/^https?:\/\//i.test(href))
              return (
                <span>
                  {label}
                  {target}
                </span>
              )
            return (
              <>
                <a
                  href={href}
                  rel="noopener noreferrer"
                  onClick={(e) => {
                    e.preventDefault()
                    void openExternal(href)
                  }}
                >
                  {label}
                  <ExternalLinkIcon className="ml-0.5 inline size-3 align-[-1px] opacity-60" aria-label="(external link)" />
                </a>
                {target}
              </>
            )
          },
          pre({ children: code }) {
            return (
              <div className="group/code relative">
                <pre tabIndex={0}>{code}</pre>
                <CopyButton
                  text={nodeText(code)}
                  label="Copy code"
                  className="absolute top-1.5 right-1.5 bg-muted opacity-0 group-focus-within/code:opacity-100 group-hover/code:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                />
              </div>
            )
          },
          table({ children: rows }) {
            return (
              <div
                tabIndex={0}
                role="region"
                aria-label="Table"
                className="my-3 overflow-x-auto rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <table>{rows}</table>
              </div>
            )
          },
          img({ src, alt }) {
            return (
              <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                [image not loaded: {alt || (typeof src === "string" ? src : "untitled")}]
              </span>
            )
          },
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
})

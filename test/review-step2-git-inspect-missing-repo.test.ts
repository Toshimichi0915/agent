import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("git_inspect on a repo folder that does not exist says so in plain words instead of a raw errno string", async () => {
  const root = tempDir("inspect-missing-")
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  const tools = createTools({
    workspace: join(root, "workspace"),
    uploads: join(root, "uploads"),
    forbidden: [],
    retryStale: false,
    env: { PATH: process.env.PATH },
  })
  const error = await Promise.resolve(tools.git_inspect({ repo: "no-such-repo", kind: "status" }, new AbortController().signal)).then(
    () => null,
    (e: Error) => e,
  )
  expect(error?.message).toBeDefined()
  expect(error!.message).not.toMatch(/ENOENT|lstat|realpath/)
  expect(error!.message).toMatch(/no-such-repo/)
})

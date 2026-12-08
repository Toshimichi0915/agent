import { expect, test } from "vitest"

import { openAiOffEffort } from "../src/daemon/llm/types.ts"
import { cannotDisableReasoning } from "../src/shared/llm.ts"

test("dated GPT-5.0 mini and nano snapshots are recognized as mandatory-reasoning models that use minimal effort", () => {
  for (const model of ["gpt-5-mini-2025-08-07", "gpt-5-nano-2025-08-07", "openai/gpt-5-mini-2025-08-07", "openai/gpt-5-nano-2025-08-07:nitro"]) {
    expect(cannotDisableReasoning(model), model).toBe(true)
    expect(openAiOffEffort(model), model).toBe("minimal")
  }
})

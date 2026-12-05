---
name: implement-and-review
description: Implement a feature, then have the changes reviewed and fixed until only minor issues remain.
disable-model-invocation: true
---

When the user asks for a feature to be added to the codebase, implement it, then have a separate subagent review the changes.

The reviewer must be able to inspect the current workspace, write test files, and run tests. It should check for:

- **Bugs:** When a reviewer finds a bug, the reviewer should write a test that fails.
- **Simplicity:** The codebase must not be unnecessarily complex. Use libraries if you can reduce a lot of code.
- **UI/UX and accessibility:** Behavior that is unintuitive or hard to understand.
- **Readability:** Internal jargon that only makes sense with prior knowledge of the project (e.g. "Gate C", "Trigger Channel", "TAINTED"). Use plain, descriptive wording instead.

Fix the issues the reviewer finds, then have the changes reviewed again. Repeat until only nitpicks remain.


import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "select-disabled",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    for (const scheme of ["light", "dark"]) {
      await A.emulateMedia({ colorScheme: scheme })
      await A.goto(t.BASE + "/settings/admin/data-sources")
      await A.getByRole("button", { name: "New data source" }).first().click()
      const colors = await A.locator("#data-source-kind option").evaluateAll((options) =>
        options.map((o) => ({ label: o.textContent, disabled: o.disabled, color: getComputedStyle(o).color })),
      )
      const enabled = colors.find((o) => !o.disabled)
      const dimmed = colors.filter((o) => o.disabled)
      assert(dimmed.length > 0, "with no integrations connected, the platform sync options should be disabled")
      for (const o of dimmed)
        assert(
          o.color !== enabled.color,
          `in the ${scheme} theme the disabled option "${o.label}" is drawn in ${o.color}, the same as the enabled "${enabled.label}", so it looks pickable but ignores the mouse`,
        )
    }
  },
  { model: false, vm: false },
)

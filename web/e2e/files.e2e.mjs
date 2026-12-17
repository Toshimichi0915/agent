import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

const MB = 1024 * 1024
const ODD = "we ird #1%.txt"
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC", "base64")

function bytes(n) {
  const units = ["B", "KB", "MB", "GB", "TB"]
  let unit = 0
  for (; n >= 1024 && unit < units.length - 1; unit++) n /= 1024
  return `${Number(n.toFixed(1))} ${units[unit]}`
}

await run("files", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "files-e2e", ownerKind: "user", ownerId: me.id })).body.id
  const root = `${t.HOME}/workspaces/${wid}`
  const api = `/api/workspaces/${wid}`
  const setQuota = async (quotaMb) => assert((await t.api(A, "PATCH", api, { quotaMb })).status === 200, "quota change failed")

  for (const dir of ["src", "old/deep", "repo/.git"]) mkdirSync(`${root}/workspace/${dir}`, { recursive: true })
  writeFileSync(`${root}/workspace/README.md`, "# hello\nline two\n")
  writeFileSync(`${root}/workspace/empty.txt`, "")
  writeFileSync(`${root}/workspace/blob.bin`, Buffer.from([0, 1, 2, 0, 255]))
  writeFileSync(`${root}/workspace/big.bin`, randomBytes(1.75 * MB))
  writeFileSync(`${root}/workspace/pixel.png`, PNG)
  writeFileSync(`${root}/workspace/secret.txt`, "hidden\n")
  chmodSync(`${root}/workspace/secret.txt`, 0o000)
  writeFileSync(`${root}/workspace/src/app.ts`, "export const answer = 42\n")
  writeFileSync(`${root}/workspace/src/${ODD}`, "odd name, plain text\n")
  writeFileSync(`${root}/workspace/old/deep/gone.txt`, "bye\n")
  writeFileSync(`${root}/workspace/repo/.git/HEAD`, "ref: refs/heads/main\n")
  writeFileSync(`${root}/workspace/repo/main.py`, "print('hi')\n")
  symlinkSync("README.md", `${root}/workspace/link`)
  writeFileSync(`${root}/cache/npm/pkg.tgz`, randomBytes(64 * 1024))
  await setQuota(2)

  const toast = (text) => A.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
  const row = (name) => A.getByRole("row").filter({ has: A.getByText(name, { exact: true }) })
  const names = () => A.locator("tbody tr td:first-child span.font-mono").allInnerTexts()
  const menu = async (name, item) => {
    await A.getByRole("button", { name: `Actions for ${name}` }).click()
    await A.getByRole("menuitem", { name: item }).click()
  }
  const dialog = A.getByRole("alertdialog")
  const meter = A.getByRole("region", { name: "Disk usage" })
  const download = async (link) => {
    const [d] = await Promise.all([A.waitForEvent("download"), link.click()])
    return d.suggestedFilename()
  }

  await A.goto(`${t.BASE}/w/${wid}`)
  await A.getByRole("link", { name: "Files", exact: true }).click()
  await A.getByRole("heading", { name: "Files", level: 1 }).waitFor()
  assert((await A.getByRole("heading", { level: 1 }).count()) === 1, "expected exactly one h1")

  await meter.getByRole("img").waitFor()
  const usage = (await t.api(A, "GET", `${api}/usage`)).body
  const used = usage.workspace + usage.cache + usage.uploads + usage.shell + usage.services
  const percent = Math.floor((used / usage.quotaBytes) * 100)
  assert(percent >= 85 && percent < 100, `test setup should land between 85% and 100%, got ${percent}%`)
  await meter.getByText(`${bytes(used)} of 2 MB (${percent}%)`).waitFor()
  assert(
    (await meter.getByRole("img").getAttribute("aria-label")) ===
      `Disk usage ${percent}% of quota: Project files ${bytes(usage.workspace)}, Caches ${bytes(usage.cache)}, Uploads ${bytes(usage.uploads)}, SSH home folders ${bytes(usage.shell)}, Services ${bytes(usage.services)}`,
    "meter label mismatch",
  )
  for (const [label, value] of [
    ["Project files", usage.workspace],
    ["Caches", usage.cache],
    ["Uploads", usage.uploads],
  ]) {
    await meter
      .locator("dl > div", { hasText: label })
      .locator("dd", { hasText: new RegExp(`^${bytes(value).replace(".", "\\.")}$`) })
      .waitFor()
  }
  await meter.getByText("Almost full").waitFor()
  await meter.getByRole("status").filter({ hasText: "at 85% or more of its quota" }).waitFor()
  assert(/border-amber/.test(await meter.getAttribute("class")), "meter should turn amber at 85%")

  await setQuota(1)
  await meter.getByText("Over quota").waitFor()
  await meter.getByRole("status").filter({ hasText: "over its quota" }).waitFor()
  await A.getByRole("tab", { name: "Uploads" }).click()
  await A.getByText("No uploads yet").waitFor()
  const choose = async (...files) => {
    const [chooser] = await Promise.all([A.waitForEvent("filechooser"), A.getByRole("button", { name: "choose files" }).click()])
    await chooser.setFiles(files)
  }
  await choose({ name: "refused.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0, 1, 2]) })
  await A.getByRole("alert").filter({ hasText: "refused.bin: This upload would put the workspace over its storage quota." }).waitFor()
  await A.getByText("No uploads yet").waitFor()
  await setQuota(2)
  await meter.getByText("Almost full").waitFor()

  await A.getByRole("tab", { name: "Browse" }).click()
  await row("README.md").waitFor()
  assert(
    JSON.stringify(await names()) ===
      JSON.stringify(["old", "repo", "src", "README.md", "big.bin", "blob.bin", "empty.txt", "link", "pixel.png", "secret.txt"]),
    `unexpected listing: ${await names()}`,
  )
  assert(!(await A.getByText(".git", { exact: true }).count()), ".git must stay hidden")
  await row("repo").getByText("git repo").waitFor()
  await row("link").getByText("Link", { exact: true }).waitFor()
  assert((await row("link").getByRole("link").count()) === 0, "symlinks must not be openable")

  await A.getByRole("link", { name: "src", exact: true }).focus()
  await A.keyboard.press("Enter")
  await A.waitForURL(`${t.BASE}/w/${wid}/files/src`)
  await A.getByRole("navigation", { name: "Path" }).getByText("src").waitFor()
  await A.getByRole("link", { name: ODD }).click()
  await A.getByLabel(`Contents of ${ODD}`).getByText("odd name, plain text").waitFor()
  const fileLink = A.getByRole("link", { name: "Download" })
  assert((await fileLink.getAttribute("href")) === `${api}/download/src/${encodeURIComponent(ODD)}`, "download link should point at the download endpoint")
  assert((await download(fileLink)) === ODD, "download should keep the file name")
  await A.reload()
  await A.getByLabel(`Contents of ${ODD}`).getByText("odd name, plain text").waitFor()

  await A.getByRole("navigation", { name: "Path" }).getByRole("link", { name: "Files" }).click()
  await A.getByRole("link", { name: "blob.bin" }).click()
  await A.getByText("This file isn't text, so it can't be shown here.").waitFor()
  await A.goBack()
  await A.getByRole("link", { name: "empty.txt" }).click()
  await A.getByText("This file is empty.").waitFor()
  await A.goBack()
  await A.getByRole("link", { name: "pixel.png" }).click()
  await A.waitForFunction(() => document.querySelector("img[alt='pixel.png']")?.naturalWidth === 10)
  await A.goBack()
  await A.getByRole("link", { name: "secret.txt" }).click()
  await A.getByRole("alert")
    .filter({ hasText: "This item's file permissions don't let hortus open it. You can still delete it." })
    .getByRole("button", { name: "Delete" })
    .click()
  await dialog.getByText("Delete item “secret.txt”?").waitFor()
  await dialog.getByRole("button", { name: "Delete", exact: true }).click()
  await toast("Deleted secret.txt")
  await A.waitForURL(`${t.BASE}/w/${wid}/files`)
  assert(!existsSync(`${root}/workspace/secret.txt`), "secret.txt should be gone from disk")
  await A.goto(`${t.BASE}/w/${wid}/files/nope/missing.txt`)
  await A.getByRole("alert").filter({ hasText: "File was not found." }).waitFor()
  await A.getByRole("link", { name: "Back to all files" }).click()

  await menu("repo", "View changes")
  await A.waitForURL(`${t.BASE}/w/${wid}/files/repo?tab=changes`)
  const gitError = A.getByRole("alert").filter({ hasText: "Changes can't be shown right now" })
  await gitError.getByText(/The VM image in .* is missing vmlinuz, initramfs\.img, agent\.ext4\. Run "hortus image build"\./).waitFor()
  await A.getByRole("button", { name: "Refresh" }).click()
  await gitError.waitFor()
  await A.getByRole("navigation", { name: "Path" }).getByRole("link", { name: "Files" }).click()
  await A.getByRole("tab", { name: "Changes" }).click()
  await A.getByText("This folder isn't a Git repository").waitFor()
  await A.getByRole("link", { name: "Back to Browse" }).click()

  await A.getByRole("link", { name: "big.bin" }).click()
  await A.getByText("This file is too large to show here.").waitFor()
  await A.getByRole("button", { name: "Delete" }).click()
  await dialog.getByText("Delete file “big.bin”?").waitFor()
  await dialog.getByRole("button", { name: "Delete", exact: true }).click()
  await toast("Deleted big.bin")
  await A.waitForURL(`${t.BASE}/w/${wid}/files`)
  await row("README.md").waitFor()
  await row("big.bin").waitFor({ state: "detached" })
  assert(!existsSync(`${root}/workspace/big.bin`), "big.bin should be gone from disk")
  await meter.getByText("Almost full").waitFor({ state: "detached" })
  assert(!/border-amber/.test(await meter.getAttribute("class")), "meter should leave the amber state")

  await menu("old", "Delete")
  await dialog.getByText("Delete folder “old”?").waitFor()
  assert(!(await dialog.getByText("Git repository").count()), "plain folders get no .git warning")
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await dialog.waitFor({ state: "hidden" })
  assert((await A.evaluate(() => document.activeElement?.getAttribute("aria-label"))) === "Actions for old", "focus should return to the row menu")
  await menu("old", "Delete")
  await dialog.getByRole("button", { name: "Delete", exact: true }).click()
  await toast("Deleted old")
  await row("old").waitFor({ state: "detached" })
  assert(!existsSync(`${root}/workspace/old`), "old/ should be gone from disk")

  await menu("repo", "Delete")
  await dialog.getByText("This folder contains a Git repository (.git).").waitFor()
  await dialog.getByText("Commits, branches and stashes that were not pushed will be lost for good.").waitFor()
  assert(await dialog.getByRole("button", { name: "Delete", exact: true }).isDisabled(), "deleting a repository needs the typed name")
  await dialog.getByLabel(/to confirm/).fill("repo")
  await dialog.getByRole("button", { name: "Delete", exact: true }).click()
  await toast("Deleted repo")
  await row("repo").waitFor({ state: "detached" })
  assert(!existsSync(`${root}/workspace/repo`), "repo/ should be gone from disk")

  const cacheBefore = (await t.api(A, "GET", `${api}/usage`)).body.cache
  await meter.locator("dl > div", { hasText: "Caches" }).getByText(bytes(cacheBefore), { exact: true }).waitFor()
  const busy = "A session is running in this workspace. Wait for it to finish or stop it, then clear the cache."
  await A.route("**/cache/clear", (r) => r.fulfill({ status: 409, json: { error: { code: "conflict", message: busy } } }), { times: 1 })
  await meter.getByRole("button", { name: "Clear caches" }).click()
  await dialog.getByRole("button", { name: "Clear caches" }).click()
  await meter.getByRole("alert").filter({ hasText: busy }).waitFor()
  assert(existsSync(`${root}/cache/npm/pkg.tgz`), "a refused clear must leave the cache alone")
  await meter.getByRole("button", { name: "Clear caches" }).click()
  await dialog.getByText(`Frees ${bytes(cacheBefore)} of package and build caches`).waitFor()
  await dialog.getByText("Your files are not touched.").waitFor()
  await dialog.getByRole("button", { name: "Clear caches" }).click()
  await toast("Cache cleared")
  await meter.getByRole("alert").waitFor({ state: "detached" })
  assert(!existsSync(`${root}/cache/npm/pkg.tgz`) && existsSync(`${root}/cache/npm`), "cache should be emptied but keep its folders")
  const cacheAfter = (await t.api(A, "GET", `${api}/usage`)).body.cache
  assert(cacheAfter < cacheBefore, "cache usage should drop")
  await meter.locator("dl > div", { hasText: "Caches" }).getByText(bytes(cacheAfter), { exact: true }).waitFor()

  mkdirSync(`${root}/workspace/many`)
  for (let i = 0; i <= 5000; i++) writeFileSync(`${root}/workspace/many/f${String(i).padStart(4, "0")}`, "")
  await A.goto(`${t.BASE}/w/${wid}/files/many`)
  await A.getByText("Showing the first 5,000 entries.").waitFor()
  assert((await A.locator("tbody tr").count()) === 5000, "truncated listings show 5000 rows")
  rmSync(`${root}/workspace/many`, { recursive: true })

  await A.getByRole("tab", { name: "Uploads" }).click()
  await choose(
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello <!-- x --> world\n") },
    { name: "data.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0, 1, 2, 3]) },
  )
  await toast("Uploaded notes.txt")
  await toast("Uploaded data.bin")
  await row("notes.txt").getByText("Suspicious content").waitFor()
  await row("data.bin").waitFor()
  assert((await row("data.bin").getByText("Suspicious content").count()) === 0, "binary uploads are not flagged")
  await row("notes.txt").getByText("23 B", { exact: true }).waitFor()
  await row("notes.txt").getByText("just now by admin", { exact: true }).waitFor()
  await A.getByRole("tab", { name: "Uploads 2" }).waitFor()
  await A.getByText("“Suspicious content” marks files").waitFor()
  assert(readdirSync(`${root}/uploads`).length === 2, "two uploads on disk")
  assert((await download(A.getByRole("link", { name: "Download notes.txt" }))) === "notes.txt", "upload download should keep the file name")

  const dataTransfer = await A.evaluateHandle(() => {
    const dt = new DataTransfer()
    dt.items.add(new File([new Uint8Array([0, 9, 9, 0])], "dropped.bin", { type: "application/octet-stream" }))
    return dt
  })
  await A.getByText("Drop files here or").dispatchEvent("drop", { dataTransfer })
  await toast("Uploaded dropped.bin")
  await row("dropped.bin").waitFor()

  await A.getByRole("button", { name: "Delete notes.txt" }).click()
  await dialog.getByText("Delete “notes.txt”?").waitFor()
  await dialog.getByRole("button", { name: "Delete", exact: true }).click()
  await toast("Upload deleted")
  await row("notes.txt").waitFor({ state: "detached" })
  await A.getByText("“Suspicious content” marks files").waitFor({ state: "detached" })
  assert(readdirSync(`${root}/uploads`).length === 2, "deleted upload should be gone from disk")

  const D = await t.page("dark")
  await t.login(D, "admin", ADMIN_PW)
  await D.goto(`${t.BASE}/w/${wid}/files/src/app.ts`)
  await D.getByLabel("Contents of app.ts").getByText("export const answer = 42").waitFor()
})

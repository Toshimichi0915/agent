import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import { ApiError } from "../errors.ts"

export const IMAGE_FILES = ["vmlinuz", "initramfs.img", "agent.ext4"] as const

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")

export function imageProblem(imageDir: string): string | null {
  const missing = IMAGE_FILES.filter((file) => !existsSync(join(imageDir, file)))
  return missing.length ? `The VM image in ${imageDir} is missing ${missing.join(", ")}. Run "hortus image build".` : null
}

export const imageOutdated = () => new ApiError(503, "image_outdated", 'The VM image is out of date. Run "hortus image build".')

function containerTool(): string {
  for (const tool of [process.env.HORTUS_CONTAINER_TOOL, "docker", "podman"]) {
    if (tool && spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0) return tool
  }
  throw new Error("Building the VM image needs docker or podman.")
}

export function buildImage(imageDir: string, log: (line: string) => void): string {
  const imagesRoot = dirname(imageDir)
  const output = join(imagesRoot, `build-${new Date().toISOString().replace(/[-:.]/g, "")}`)
  mkdirSync(imagesRoot, { recursive: true, mode: 0o700 })
  const tool = containerTool()
  log(`Building the VM image with ${tool} (this downloads a base system the first time)...`)
  try {
    execFileSync(tool, ["build", "--file", join(packageRoot, "image/Dockerfile"), "--output", `type=local,dest=${output}`, packageRoot], {
      stdio: "inherit",
      env: { ...process.env, DOCKER_BUILDKIT: "1" },
    })
    const problem = imageProblem(output)
    if (problem) throw new Error(problem)
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  }
  const link = `${imageDir}.new`
  rmSync(link, { force: true })
  symlinkSync(output, link)
  renameSync(link, imageDir)
  for (const entry of readdirSync(imagesRoot))
    if (entry.startsWith("build-") && entry !== basename(output)) rmSync(join(imagesRoot, entry), { recursive: true, force: true })
  return output
}

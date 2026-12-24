import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { fullImage, imageProblem, mountPathProblem, parseArgs, quoteArgs } from "../src/shared/services.ts"

const rules = { allowedRegistries: null, baseDomain: "apps.example" }

test("a short image name means Docker Hub", () => {
  expect(fullImage("postgres:17")).toBe("docker.io/library/postgres:17")
  expect(fullImage("acme/db")).toBe("docker.io/acme/db")
  expect(fullImage("index.docker.io/redis")).toBe("docker.io/library/redis")
  expect(fullImage("GHCR.io/acme/db:1")).toBe("ghcr.io/acme/db:1")
  expect(fullImage("localhost:5000/db")).toBe("localhost:5000/db")
})

test.each([
  ["postgres:17", null],
  [`ghcr.io/acme/db@sha256:${"a".repeat(64)}`, null],
  ["registry.example:5000/a/b_c-d.e:v1.2", null],
  ["", "Enter an image"],
  ["postgres 17", "spaces"],
  ["-v", "can't start with -"],
  ["docker://postgres", "without https:// or docker://"],
  ["oci-archive:/etc/passwd", "without https:// or docker://"],
  ["Postgres", "Use lowercase"],
  ["postgres@sha256:abc", "isn't a valid image"],
  ["db.service.hortus:5432/x", "for its own services or web apps"],
  ["198.18.0.4:5000/x", "for its own services or web apps"],
  ["wiki.apps.example/x", "for its own services or web apps"],
])("the image %j is checked", (image, problem) => {
  if (problem) expect(imageProblem(image, rules)).toContain(problem)
  else expect(imageProblem(image, rules)).toBeNull()
})

test("an operator's list of allowed registries is enforced for short names too", () => {
  const only = { ...rules, allowedRegistries: ["ghcr.io"] }
  expect(imageProblem("ghcr.io/acme/db", only)).toBeNull()
  expect(imageProblem("postgres", only)).toBe("Images from docker.io aren't allowed on this server. Allowed: ghcr.io.")
})

test("commands are split like a shell does and survive being shown and read back", () => {
  expect(parseArgs(`postgres -c 'a b' "c \\"d\\"" e\\ f ''`)).toEqual(["postgres", "-c", "a b", 'c "d"', "e f", ""])
  expect(parseArgs("broken 'quote")).toBeNull()
  expect(parseArgs("broken \\")).toBeNull()
  const args = ["sh", "-c", "echo 'it''s' $HOME; x=\"1\"", "", "tab\there", "日本語"]
  expect(parseArgs(quoteArgs(args))).toEqual(args)
})

test.each(["/data", "/var/lib/postgresql/data", "/procedure"])("a volume can be at %s", (path) => expect(mountPathProblem(path)).toBeNull())
test.each(["", "data", "/", "/data/", "/a//b", "/a/../b", "/a:ro", "/a,b", "/a\\b", "/proc", "/proc/1", "/sys", "/dev/shm"])(
  "a volume can't be at %j",
  (path) => expect(mountPathProblem(path)).not.toBeNull(),
)

test("services and the image cache are on by default, and settings that can't work are refused", () => {
  const config = configSchema.parse({})
  expect(config.services).toMatchObject({ enabled: true, allowed_registries: null })
  expect(config.containers).toMatchObject({ execution_podman_enabled: true, registry_cache_enabled: true })
  expect(() => configSchema.parse({ services: { allowed_registries: [] } })).toThrow("List at least one registry")
  for (const endpoint of ["http://embed.service.hortus:8080/v1", "http://198.18.1.7:8080/v1"])
    expect(() => configSchema.parse({ data_source_search: { embedding: { mode: "api", model: "m", endpoint } } })).toThrow("can't point at a container service")
  expect(() => configSchema.parse({ services: { allowed_registries: ["https://ghcr.io"] } })).toThrow()
  expect(() => configSchema.parse({ containers: { registry_cache_max_mb: 256, max_blob_mb: 512 } })).toThrow("can't be larger")
  expect(() => configSchema.parse({ containers: { registry_mirrors: [{ prefix: "docker.io", location: "198.18.0.4:5000/docker.io" }] } })).toThrow(
    "can't point at a service or web app of this server",
  )
})

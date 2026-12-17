import { homedir } from "node:os"
import { join, resolve } from "node:path"

export type Paths = ReturnType<typeof resolvePaths>

export function resolvePaths(home = process.env.HORTUS_HOME ?? join(homedir(), ".hortus")) {
  home = resolve(home)
  return {
    home,
    db: join(home, "db.sqlite"),
    masterKey: join(home, "master.key"),
    config: join(home, "hortusd.json"),
    paused: join(home, "PAUSED"),
    runDir: join(home, "run"),
    cliSock: join(home, "run", "cli.sock"),
    vmRun: join(home, "run", "vm"),
    dataSourceBlobs: join(home, "data_source_blobs"),
    sessionBlobs: join(home, "session_blobs"),
    imageCache: join(home, "oci_cache"),
    embeddingModels: join(home, "models", "embeddings"),
  }
}

export function expandHome(p: string, home: string): string {
  if (p === "~/.hortus" || p.startsWith("~/.hortus/")) return join(home, p.slice("~/.hortus".length))
  if (p === "~" || p.startsWith("~/")) return join(homedir(), p.slice(1))
  return resolve(p)
}

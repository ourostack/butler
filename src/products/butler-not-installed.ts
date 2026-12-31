import * as fs from "node:fs"
import * as path from "node:path"

import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { BUTLER_AGENT_NAMES } from "../heart/butler-agent"

/** Not there at all. A file he can't read is an installed Butler with another problem. */
function isMissing(file: string): boolean {
  try { fs.statSync(file); return false } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" }
}

/**
 * What to tell someone who started his container without running the installer, or null when this isn't that: only his own
 * container starts a program with `--package-managed-agent`, and only the installer makes his files.
 */
export function notInstalledMessage(argv: readonly string[], findBundlesRoot: () => string): string | null {
  if (!["daemon-entry.js", "start.js"].includes(path.basename(argv[1] ?? "")) || !argv.includes("--package-managed-agent")) return null
  const bundlesRoot = findBundlesRoot()
  if (!BUTLER_AGENT_NAMES.every((name) => isMissing(path.join(bundlesRoot, `${name}.ouro`, "agent.json")))) return null
  emitNervesEvent({ level: "error", component: "daemon", event: "daemon.butler_not_installed", message: "the Butler's container started without his files", meta: { bundlesRoot } })
  return "Butler is not installed on this server yet. Remove this container, then follow https://ouroboros.bot/butler/guide/"
}

import * as fs from "node:fs"
import * as path from "node:path"

import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { BUTLER_AGENT_NAMES } from "../heart/butler-agent"

/**
 * What to tell someone who started his container without running the installer, or null when this isn't that: only his own
 * container starts the daemon with `--package-managed-agent`, and only the installer makes his files.
 */
export function notInstalledMessage(argv: readonly string[], bundlesRoot: string): string | null {
  if (path.basename(argv[1] ?? "") !== "daemon-entry.js" || !argv.includes("--package-managed-agent")) return null
  if (BUTLER_AGENT_NAMES.some((name) => fs.existsSync(path.join(bundlesRoot, `${name}.ouro`, "agent.json")))) return null
  emitNervesEvent({ level: "error", component: "daemon", event: "daemon.butler_not_installed", message: "the Butler's container started without his files", meta: { bundlesRoot } })
  return "Butler is not installed on this server yet. Remove this container, then follow https://ouroboros.bot/butler/guide/"
}

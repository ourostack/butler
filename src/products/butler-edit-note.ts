import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

import { noteEditByCall, startsWithReleaseFiles } from "../heart/daemon/butler-restarts"
import { inspectSanctuaryPackageManagedBundle, managedFilesThatDiffer, onlyEditedSinceStart, SANCTUARY_PACKAGE_MANAGED_FILES } from "../heart/daemon/sanctuary-bundle-migration"
import { butlerPackageRoot, butlerPackageVersion } from "./butler-package"

/** What is at a release file's path. `state` differs whenever anything the health check or a start looks at does. */
interface Found { state: string; /** What is wrong with it, when it isn't a plain file he can read. */ wrong?: string; mode?: string }

function through(file: string): string {
  try { return String(fs.statSync(file).mtimeMs) } catch { return "leads nowhere" }
}

/** Looks at each step of the path itself, as the health check and a start do: they refuse a link even when it leads to the right file. */
function look(agentRoot: string, relative: string): Found {
  const steps = relative.split("/"), file = path.join(agentRoot, relative)
  try {
    for (let depth = 1; depth <= steps.length; depth += 1) {
      const step = steps.slice(0, depth).join("/"), at = path.join(agentRoot, step), stat = fs.lstatSync(at), last = depth === steps.length
      if (stat.isSymbolicLink()) return { state: `${step} links to ${fs.readlinkSync(at)}, ${through(file)}`, wrong: last ? "a link" : `behind a link at ${step}` }
      if (last ? !stat.isFile() : !stat.isDirectory()) return { state: `${step} is ${stat.mode}`, wrong: last ? "not a file" : `${step} isn't a folder` }
      if (!last) continue
      const mode = (stat.mode & 0o777).toString(8).padStart(4, "0")
      try {
        return { state: `${mode} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`, mode }
      } catch { return { state: `${mode} unreadable`, wrong: `unreadable, permissions ${mode}` } }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { state: String(error), wrong: "unreadable" }
  }
  return { state: "missing", wrong: "missing" }
}

/** Tells him, with the result of the call that did it, that a file he changed is his release's, so the change won't last. */
export function releaseFileNote(agentRoot: string): (() => string | undefined) | undefined {
  if (!startsWithReleaseFiles()) return undefined
  const seen = () => new Map(SANCTUARY_PACKAGE_MANAGED_FILES.map((file) => [file as string, look(agentRoot, file)]))
  const before = seen()
  return () => {
    const at = Date.now(), after = seen()
    const touched = (file: string): boolean => before.get(file)!.state !== after.get(file)!.state
    if (!SANCTUARY_PACKAGE_MANAGED_FILES.some(touched)) return undefined
    const installed = { packageRoot: path.join(butlerPackageRoot(), "deploy", "unraid", "sanctuary.ouro"), agentRoot, runtimePackageVersion: butlerPackageVersion() }
    const differs = managedFilesThatDiffer(installed)
    noteEditByCall(differs, at)
    const now = differs.filter(({ file }) => touched(file)), others = differs.filter(({ file }) => !touched(file))
    if (!now.length) return undefined
    const onlyPermissions = now.every(({ was }) => was === "given other permissions")
    const named = now.map(({ file, was }) => {
      const { wrong, mode } = after.get(file)!
      return `${file} (${wrong ?? (was === "given other permissions" ? `the release's own content, but permissions ${mode} where it has 0600` : was)})`
    }).join(", ")
    const state = inspectSanctuaryPackageManagedBundle(installed)
    const passes = onlyEditedSinceStart(state), startMends = state.ok && state.data.journalState === "absent"
    const [it, belongs, copy] = now.length === 1 ? ["it", "It belongs", "copy"] : ["them", "They belong", "copies"]
    return [
      `${named}: not as your release installed ${it}. ${belongs} to the release, so this won't last${startMends ? `: your next restart or update puts the release's ${copy} back` : ""}. The release's ${copy}: ${installed.packageRoot}.`,
      ...(passes ? [] : [`Your health check fails over this, and then you're restarted${startMends ? "" : ", which can't be counted on to mend it"}. Put ${it} back now${others.length ? `, and ${others.map(({ file }) => file).join(", ")} too` : ""}: clear what stands at the path, copy the release's file there as a plain file in a real folder, and chmod it 600.`]),
      onlyPermissions
        ? "chmod 600 makes it right; there is nothing to report."
        : "A fix that should last goes into the release: send it with report_failure, or open an issue at https://github.com/ourostack/butler/issues. That page is public, so leave out names, titles and anything else about this house, which goes in your own files.",
    ].join(" ")
  }
}

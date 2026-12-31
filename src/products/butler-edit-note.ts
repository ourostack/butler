import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

import { noteEditedFiles, startsWithReleaseFiles } from "../heart/daemon/butler-restarts"
import { managedFilesThatDiffer, SANCTUARY_PACKAGE_MANAGED_FILES } from "../heart/daemon/sanctuary-bundle-migration"
import { butlerPackageRoot } from "./butler-package"

function look(file: string): string {
  try {
    return `${fs.statSync(file).mode} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`
  } catch {
    return "unreadable"
  }
}

/** Tells him, with the result of the call that did it, that a file he changed is his release's, so the change won't last. */
export function releaseFileNote(agentRoot: string): (() => string | undefined) | undefined {
  if (!startsWithReleaseFiles()) return undefined
  const seen = () => SANCTUARY_PACKAGE_MANAGED_FILES.map((file) => look(path.join(agentRoot, file)))
  const before = seen()
  return () => {
    const after = seen()
    const touched = SANCTUARY_PACKAGE_MANAGED_FILES.filter((_, index) => before[index] !== after[index])
    if (!touched.length) return undefined
    const packageRoot = path.join(butlerPackageRoot(), "deploy", "unraid", "sanctuary.ouro")
    const differs = managedFilesThatDiffer({ packageRoot, agentRoot })
    // So an update right after this is still told which files it put back.
    noteEditedFiles(differs, Date.now())
    const now = differs.filter(({ file }) => touched.some((name) => name === file))
    if (!now.length) return undefined
    const [it, belongs, copy] = now.length === 1 ? ["it", "It belongs", "copy"] : ["them", "They belong", "copies"]
    return [
      `${now.map(({ file, was }) => `${file} (${was})`).join(", ")}: not as your release installed ${it}. ${belongs} to the release, so this won't last: your next restart or update puts the release's ${copy} back, from ${packageRoot}.`,
      ...(now.some(({ was }) => was === "missing" || was === "unreadable") ? ["Your health check fails while one of these is missing or unreadable, and then you're restarted: put it back now."] : []),
      "A fix that should last goes into the release: send it with report_failure, or open an issue at https://github.com/ourostack/butler/issues. What is only about this house goes in your own files.",
    ].join(" ")
  }
}

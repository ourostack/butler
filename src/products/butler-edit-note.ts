import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"

import { noteEditByCall, startsWithReleaseFiles } from "../heart/daemon/butler-restarts"
import { BUNDLE_META_VERSION_FIELDS, inspectSanctuaryPackageManagedBundle, inspectSanctuaryPackageManagedBundleRollback, managedFilesThatDiffer, onlyEditedSinceStart, SANCTUARY_PACKAGE_MANAGED_FILES } from "../heart/daemon/sanctuary-bundle-migration"
import { butlerPackageRoot, butlerPackageVersion } from "./butler-package"

const META = "bundle-meta.json"
/** What the health check compares with the release. Of `bundle-meta.json` that is only its version fields and permissions. */
const COMPARED: readonly string[] = [...SANCTUARY_PACKAGE_MANAGED_FILES, META]

interface Found {
  /** Differs whenever anything the health check or a start looks at does. */
  state: string
  /** What is wrong with it, or undefined when it is as the release installed it. */
  wrong?: string
  /** `content` and `permissions`: a plain file he can read. `replace`: anything else that is wrong. */
  how?: "content" | "permissions" | "replace"
}

function through(file: string): string {
  try { return String(fs.statSync(file).mtimeMs) } catch { return "leads nowhere" }
}

/** What the health check compares of a file's content. */
function compared(file: string, relative: string): string {
  const content = fs.readFileSync(file)
  if (relative !== META) return crypto.createHash("sha256").update(content).digest("hex")
  try {
    const meta = JSON.parse(content.toString("utf8")) as Record<string, unknown>
    return JSON.stringify(BUNDLE_META_VERSION_FIELDS.map((field) => meta[field]))
  } catch { return "not readable as JSON" }
}

/** Looks at each step of the path itself, as the health check and a start do: they refuse a link even when it leads to the right file. */
function look(agentRoot: string, packageRoot: string, relative: string): Found {
  const steps = relative.split("/"), file = path.join(agentRoot, relative)
  const broken = (state: string, wrong: string): Found => ({ state, wrong, how: "replace" })
  try {
    for (let depth = 1; depth < steps.length; depth += 1) {
      const step = steps.slice(0, depth).join("/"), at = path.join(agentRoot, step), stat = fs.lstatSync(at)
      if (stat.isSymbolicLink()) return broken(`${step} links to ${fs.readlinkSync(at)}, ${through(file)}`, `behind a link at ${step}`)
      if (!stat.isDirectory()) return broken(`${step} is ${stat.mode}`, `${step} isn't a folder`)
    }
    const stat = fs.lstatSync(file), mode = (stat.mode & 0o777).toString(8).padStart(4, "0")
    if (stat.isSymbolicLink()) return broken(`links to ${fs.readlinkSync(file)}, ${through(file)}`, "a link")
    if (!stat.isFile()) return broken(`is ${stat.mode}`, "not a file")
    let content: string
    try { content = compared(file, relative) } catch { return broken(`${mode} unreadable`, `unreadable, ${mode}`) }
    const state = `${mode} ${content}`
    if (content !== compared(path.join(packageRoot, relative), relative)) return { state, wrong: "changed", how: relative === META ? "replace" : "content" }
    return mode === "0600" ? { state } : { state, wrong: `permissions ${mode}`, how: "permissions" }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? broken("missing", "missing") : broken(String(error), "out of reach")
  }
}

/** The folders on the way to these files that have to be made right before a file can be put there. */
function foldersToMend(agentRoot: string, files: string[]): string[] {
  const usable = (folder: string): boolean => {
    try {
      fs.accessSync(folder, fs.constants.W_OK | fs.constants.X_OK)
      return fs.lstatSync(folder).isDirectory()
    } catch { return false }
  }
  const folders = files.flatMap((file) => {
    const steps = file.split("/").slice(0, -1)
    return [agentRoot, ...steps.map((_, index) => path.join(agentRoot, ...steps.slice(0, index + 1)))]
  })
  return [...new Set(folders)].filter((folder) => !usable(folder)).map((folder) => path.relative(agentRoot, folder) || agentRoot)
}

/** Whether an update is held, or is itself what fails the health check. */
function update(agentRoot: string): "none" | "held" | "stuck" {
  try {
    const record = inspectSanctuaryPackageManagedBundleRollback(agentRoot)
    return !record ? "none" : record.state === "committing" ? "stuck" : "held"
  } catch { return "stuck" }
}

/**
 * Tells him, with the result of the call that did it, that a file he changed is his release's, so the change won't last. When the
 * health check fails after it, names everything that has to be put right for it to pass. It never says that a restart mends that.
 */
export function releaseFileNote(agentRoot: string): (() => string | undefined) | undefined {
  if (!startsWithReleaseFiles()) return undefined
  const packageRoot = path.join(butlerPackageRoot(), "deploy", "unraid", "sanctuary.ouro")
  const seen = () => new Map(COMPARED.map((file) => [file, look(agentRoot, packageRoot, file)]))
  const before = seen()
  return () => {
    const at = Date.now(), after = seen()
    const touched = COMPARED.filter((file) => before.get(file)!.state !== after.get(file)!.state)
    if (!touched.length) return undefined
    const installed = { packageRoot, agentRoot, runtimePackageVersion: butlerPackageVersion() }
    noteEditByCall(managedFilesThatDiffer(installed), at)

    const how = (file: string) => after.get(file)!.how, listed = (files: string[]): string => files.map((file) => `${file} (${after.get(file)!.wrong})`).join(", ")
    const inspected = inspectSanctuaryPackageManagedBundle(installed), passes = (inspected.ok && inspected.data.ready) || onlyEditedSinceStart(inspected)
    const pending = update(agentRoot)
    // Without an update, the check lets an edited file be. With one, or in bundle-meta.json, it lets nothing be.
    const failing = passes ? [] : COMPARED.filter((file) => how(file) === "replace" || (how(file) && (pending !== "none" || file === META)))
    const changed = touched.filter(how), harmless = changed.filter((file) => !failing.includes(file))
    if (!changed.length && passes) return undefined

    const chmod = failing.filter((file) => how(file) === "permissions"), replace = failing.filter((file) => how(file) !== "permissions")
    const folders = foldersToMend(agentRoot, replace)
    const elsewhere = pending === "stuck" || !failing.length || (!inspected.ok && inspected.error.code === "invalid_journal")
    return [
      ...(harmless.length ? [`No longer as your release installed: ${listed(harmless)}.`] : []),
      ...(passes ? [] : ["Your health check fails now, so you'd be restarted, and that may not mend it."]),
      ...(failing.length ? ["Put this right now."] : []),
      ...(folders.length ? [`First make these real folders with chmod 700, keeping what they hold: ${folders.join(", ")}.`] : []),
      ...(chmod.length ? [`chmod 600: ${listed(chmod)}.`] : []),
      ...(replace.length ? [`Move what's there aside, copy the release's file in and chmod it 600: ${listed(replace)}.`] : []),
      ...(!passes && elsewhere ? [`${failing.length ? "An unfinished update is in the way too" : "The release's files aren't why"}: see sanctuary_get_install_state.`] : []),
      ...(changed.length || replace.length ? [`The release's files are in ${packageRoot}.`] : []),
      ...(changed.length ? ["You only ever start with those, so a change to them won't last."] : []),
      ...(changed.some((file) => how(file) !== "permissions")
        ? ["A lasting fix goes into the release: use report_failure, or open an issue at https://github.com/ourostack/butler/issues. That page is public: leave out names, titles and anything else about this house."]
        : []),
    ].join(" ")
  }
}

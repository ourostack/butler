import * as fs from "node:fs"
import * as path from "node:path"

import { noteEditByCall, startsWithReleaseFiles } from "../heart/daemon/butler-restarts"
import { BUNDLE_META_VERSION_FIELDS, inspectSanctuaryPackageManagedBundle, managedFilesThatDiffer, onlyEditedSinceStart, SANCTUARY_BUNDLE_COMMITTING_FILE, SANCTUARY_BUNDLE_ROLLBACK_FILE, SANCTUARY_PACKAGE_MANAGED_FILES, SANCTUARY_RETIRED_FILES } from "../heart/daemon/sanctuary-bundle-migration"
import { butlerPackageRoot, butlerPackageVersion } from "./butler-package"

const META = "bundle-meta.json"
/** What the health check compares with the release. Of `bundle-meta.json` that is only its version fields and permissions. */
const COMPARED: readonly string[] = [...SANCTUARY_PACKAGE_MANAGED_FILES, META]
/** The folders the health check lists. "" is his home. */
const FOLDERS: readonly string[] = ["", ...new Set([...SANCTUARY_PACKAGE_MANAGED_FILES, ...SANCTUARY_RETIRED_FILES].map((file) => path.dirname(file)).filter((folder) => folder !== "."))]
/** What an update leaves while it is held. The health check wants these at 0600 too. */
const RECORDS: readonly string[] = [SANCTUARY_BUNDLE_ROLLBACK_FILE, SANCTUARY_BUNDLE_COMMITTING_FILE]

/** What the harness lets through of a note. */
const LONGEST = 1_000

/** `closed`: what is in it can't be read. `unseen`: a folder on the way has to be mended first; `wrong` is empty when nothing can be told until then. */
interface Wrong { how: "folder" | "aside" | "closed" | "content" | "permissions" | "real" | "replace" | "unseen"; wrong: string }

const permissions = (stat: fs.Stats): string => (stat.mode & 0o777).toString(8).padStart(4, "0")
const parent = (relative: string): string => relative.includes("/") ? path.dirname(relative) : ""
const depth = (relative: string): number => relative ? relative.split("/").length : 0
const lstat = (file: string): fs.Stats | undefined => {
  try { return fs.lstatSync(file) } catch { return undefined }
}
const can = (file: string, mode: number): boolean => {
  try { fs.accessSync(file, mode); return true } catch { return false }
}
const linkTo = (link: string): string => fs.existsSync(link) ? "a link" : "a link to nothing"
/** As the health check has it: a link that leads nowhere has nothing to list, which is fine. */
const canList = (folder: string): boolean => {
  try { fs.readdirSync(folder); return true } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" }
}

/** Changes whenever the file, or a folder on the way to it, is changed. Reads no content, because every call of his waits for it. */
function mark(agentRoot: string, relative: string): string {
  const one = (file: string, whole: boolean): string => {
    try {
      const stat = fs.lstatSync(file, { bigint: true })
      const own = `${stat.ino} ${stat.mode}${whole ? ` ${stat.size} ${stat.mtimeNs} ${stat.ctimeNs}` : ""}`
      return stat.isSymbolicLink() ? `${own} to ${real(file, whole)}` : own
    } catch (error) { return String((error as NodeJS.ErrnoException).code) }
  }
  const real = (link: string, whole: boolean): string => {
    try { return one(fs.realpathSync(link), whole) } catch { return "nowhere" }
  }
  const steps = relative.split("/").filter(Boolean), isFolder = FOLDERS.includes(relative)
  return [agentRoot, ...steps.map((_, index) => path.join(agentRoot, ...steps.slice(0, index + 1)))]
    .map((step, index) => one(step, !isFolder && index === steps.length)).join("; ")
}

const stepsTo = (file: string): string[] => file.split("/").map((_, index, all) => all.slice(0, index + 1).join("/"))

/** The first step to one of his own files that a held update minds: a link, or the wrong kind of thing. A missing file is fine. */
const inTheWay = (agentRoot: string, file: string): string | undefined => stepsTo(file).find((step) => {
  const stat = lstat(path.join(agentRoot, step))
  return stat && !(step === file ? stat.isFile() : stat.isDirectory())
})

/** The part of a mark that is about the file itself. */
const itself = (marked: string): string => marked.slice(marked.lastIndexOf("; "))

function wrongFolder(folder: string, relative: string, held: boolean): Wrong | undefined {
  const stat = lstat(folder)
  if (!stat) return undefined
  // Nothing of the release is in a retired file's folder, so it only has to be listed, and a link there only stops an update that is held.
  const onlyListed = !COMPARED.some((file) => relative === "" || file.startsWith(`${relative}/`))
  if (stat.isSymbolicLink() && (held || !onlyListed)) return { how: "folder", wrong: linkTo(folder) }
  if (!stat.isSymbolicLink() && !stat.isDirectory()) return { how: "folder", wrong: "not a folder" }
  return (onlyListed ? canList(folder) : can(folder, fs.constants.R_OK | fs.constants.X_OK)) ? undefined : { how: "folder", wrong: stat.isSymbolicLink() ? linkTo(folder) : `permissions ${permissions(stat)}` }
}

/** What the health check compares of a file's content. */
function compared(file: string, relative: string): Buffer {
  const content = fs.readFileSync(file)
  if (relative !== META) return content
  try {
    const meta = JSON.parse(content.toString("utf8")) as Record<string, unknown>
    return Buffer.from(JSON.stringify(BUNDLE_META_VERSION_FIELDS.map((field) => meta[field])))
  } catch { return Buffer.from("not readable as JSON") }
}

/** Goes by the path itself, as the health check and a start do: they refuse a link even when it leads to the right file. */
function wrongFile(agentRoot: string, packageRoot: string, relative: string): Wrong | undefined {
  const file = path.join(agentRoot, relative), stat = lstat(file)
  if (!stat) return { how: "replace", wrong: "missing" }
  if (stat.isSymbolicLink()) return { how: "replace", wrong: "a link" }
  if (!stat.isFile()) return { how: "replace", wrong: "not a file" }
  if (!can(file, fs.constants.R_OK)) return { how: "closed", wrong: `permissions ${permissions(stat)}` }
  if (!compared(file, relative).equals(compared(path.join(packageRoot, relative), relative))) return { how: relative === META ? "replace" : "content", wrong: "changed" }
  return permissions(stat) === "0600" ? undefined : { how: "permissions", wrong: `permissions ${permissions(stat)}` }
}

/** What an update that is held took away or rewrote besides the release's files. It wants nothing but plain files there, whatever is in them. */
function recordedFiles(agentRoot: string): string[] {
  const files = RECORDS.flatMap((record): unknown[] => {
    try { return (JSON.parse(fs.readFileSync(path.join(agentRoot, record), "utf8")) as { files: { relative: unknown }[] }).files.map((file) => file.relative) } catch { return [] }
  })
  return [...new Set([...SANCTUARY_RETIRED_FILES, ...files.filter((file): file is string => typeof file === "string" && !COMPARED.includes(file))])]
}

/** Everything the health check looks at that isn't as it was installed. */
function whatIsWrong(agentRoot: string, packageRoot: string, held: boolean, recorded: string[]): Map<string, Wrong> {
  const found = new Map<string, Wrong>()
  const note = (item: string, look: () => Wrong | undefined): void => {
    const behind = FOLDERS.some((folder) => folder !== item && (folder === "" || item.startsWith(`${folder}/`)) && found.has(folder))
    const seen = look()
    const wrong = behind ? { how: "unseen" as const, wrong: seen && lstat(path.join(agentRoot, item)) ? seen.wrong : "" } : seen
    if (wrong) found.set(item, wrong)
  }
  for (const folder of FOLDERS) note(folder, () => wrongFolder(path.join(agentRoot, folder), folder, held))
  for (const file of COMPARED) note(file, () => wrongFile(agentRoot, packageRoot, file))
  for (const file of recorded) {
    const bad = inTheWay(agentRoot, file)
    if (bad && !found.has(bad)) note(bad, () => ({ how: bad !== file ? "folder" : (SANCTUARY_RETIRED_FILES as readonly string[]).includes(file) ? "aside" : "real", wrong: lstat(path.join(agentRoot, bad))!.isSymbolicLink() ? linkTo(path.join(agentRoot, bad)) : bad === file ? "not a file" : "not a folder" }))
  }
  for (const record of RECORDS) {
    note(record, () => {
      const stat = lstat(path.join(agentRoot, record))
      return stat?.isFile() && permissions(stat) !== "0600" ? { how: "permissions", wrong: `permissions ${permissions(stat)}` } : undefined
    })
  }
  return found
}

/**
 * Tells him, with the result of the call that did it, that a file he changed is his release's, so the change won't last. When the
 * health check fails after it, names what has to be put right for it to pass. What can't be seen until then, the result of the call
 * that puts it right tells. It never says that a restart mends anything.
 */
export function releaseFileNote(agentRoot: string): (() => string | undefined) | undefined {
  if (!startsWithReleaseFiles()) return undefined
  const marks = (recorded: string[]) => new Map([...[...FOLDERS, ...COMPARED, ...RECORDS].map((item) => [item, mark(agentRoot, item)] as const), ...recorded.map((item) => [item, String(inTheWay(agentRoot, item))] as const)])
  const before = marks(recordedFiles(agentRoot))
  return () => {
    const at = Date.now(), recorded = recordedFiles(agentRoot), after = marks(recorded)
    const touched = [...after.keys()].filter((item) => before.get(item) !== after.get(item))
    if (!touched.length) return undefined
    const packageRoot = path.join(butlerPackageRoot(), "deploy", "unraid", "sanctuary.ouro")
    const installed = { packageRoot, agentRoot, runtimePackageVersion: butlerPackageVersion() }
    noteEditByCall(managedFilesThatDiffer(installed), at)

    const has = (record: string): boolean => lstat(path.join(agentRoot, record)) !== undefined, held = RECORDS.some(has)
    const inspected = inspectSanctuaryPackageManagedBundle(installed), passes = (inspected.ok && inspected.data.ready) || onlyEditedSinceStart(inspected)
    const wrong = whatIsWrong(agentRoot, packageRoot, held, held ? recorded : []), how = (item: string) => wrong.get(item)?.how
    const changed = touched.filter((item) => COMPARED.includes(item) && wrong.get(item)?.wrong && itself(before.get(item)!) !== itself(after.get(item)!))
    if (passes && !changed.length) return undefined

    // Without an update, the check lets an edited file be. With one, or in bundle-meta.json, it lets nothing be.
    const fails = (item: string): boolean => how(item) === "content" || how(item) === "permissions" ? held || item === META : how(item) !== "unseen"
    const failing = passes ? [] : [...wrong.keys()].filter(fails)
    const chmod = failing.filter((item) => how(item) === "permissions" || how(item) === "closed")
    const replace = failing.filter((item) => how(item) === "replace" || how(item) === "content")
    const aside = failing.filter((item) => how(item) === "aside")
    const real = failing.filter((item) => how(item) === "real")
    // A thing can only be moved or put where there is a folder he can write in.
    const open = (relative: string): void => {
      const folder = path.join(agentRoot, relative), stat = lstat(folder)
      if (!can(folder, fs.constants.W_OK)) wrong.set(relative, { how: "folder", wrong: stat ? `permissions ${permissions(stat)}` : "missing" })
    }
    for (const file of [...replace, ...aside, ...real]) open(parent(file))
    for (const [folder, found] of [...wrong]) if (folder && found.how === "folder" && !found.wrong.startsWith("permissions")) open(parent(folder))
    const folders = passes ? [] : [...new Set([...FOLDERS, ...wrong.keys()])].filter((folder) => how(folder) === "folder")
      .sort((one, other) => depth(one) - depth(other))
    // Of his own files, what an update took down is all that is left when nothing is where they were.
    const lost = [...folders, ...real].some((item) => ["a link to nothing", "not a file", "not a folder"].includes(wrong.get(item)!.wrong)
      && recorded.some((file) => !(SANCTUARY_RETIRED_FILES as readonly string[]).includes(file) && stepsTo(file).includes(item)))
    const elsewhere = !passes && (!failing.length || has(SANCTUARY_BUNDLE_COMMITTING_FILE) || (!inspected.ok && inspected.error.code === "invalid_journal" && !folders.length && !aside.length && !real.length && !chmod.some((item) => RECORDS.includes(item))))

    /**
     * Names at most `most` things for each step. With none, only the folders, which come first anyway: mending those brings the next
     * note. Every file the call changed is named whatever `most` is, because no later note does that.
     */
    const say = (most: number, brief = false): string => {
      const listed = (items: string[], limit = items.length): string => items.slice(0, limit).map((item) => `${item || agentRoot} (${wrong.get(item)!.wrong})`).join(", ") + (items.length > limit ? `, and ${items.length - limit} more` : "")
      const step = (words: string, items: string[]): string[] => items.length && most ? [`${words}: ${listed(items, most)}.`] : []
      const left = [chmod, real, aside, replace].some((items) => items.length > most)
      const shown = [chmod, replace].flatMap((items) => items.slice(0, most))
      const unnamed = changed.filter((item) => !shown.includes(item))
      return [
        ...(unnamed.length ? [`No longer as your release installed: ${brief ? unnamed.join(", ") : listed(unnamed)}.`] : []),
        ...(passes ? [] : ["Your health check fails now, so you'd be restarted, and that may not mend it."]),
        ...(failing.length ? ["Put this right now."] : []),
        ...(folders.length ? [`First make these real folders with chmod 700, keeping what they hold: ${listed(folders)}.`] : []),
        ...step("chmod 600", chmod),
        ...step("Make these real files again, with what they held", real),
        ...(lost && !brief ? [`What some of your own files held isn't there now: ${RECORDS.find(has)} has it from before the update, as contentBase64.`] : []),
        ...step("Move these aside", aside),
        ...step("Move what's there aside, copy the release's file in and chmod it 600", replace),
        ...(elsewhere ? [`Something else fails it${failing.length ? " too" : ""}: see sanctuary_get_install_state.`] : []),
        ...(left || (!passes && !inspected.ok && !elsewhere) ? ["If more is wrong, the result of the call that does this says so."] : []),
        ...(most && (changed.length || replace.length) ? [`The release's files are in ${packageRoot}.`] : []),
        ...(changed.length ? ["You only ever start with the release's files, so a change to them won't last."] : []),
        ...(changed.some((item) => !wrong.get(item)!.wrong.startsWith("permissions"))
          ? [brief ? "A lasting fix goes into the release: use report_failure." : "A lasting fix goes into the release: use report_failure, or open an issue at https://github.com/ourostack/butler/issues. That page is public: leave out names, titles and anything else about this house."]
          : []),
      ].join(" ")
    }
    // Each note gives him at least one step: the folders, or one of the rest.
    const lengths = Array.from({ length: COMPARED.length + RECORDS.length + (folders.length ? 1 : 0) }, (_, index) => COMPARED.length + RECORDS.length - index)
    let text = say(lengths[0]!)
    for (const brief of [false, true]) for (const most of lengths) if (text.length > LONGEST) text = say(most, brief)
    return text
  }
}

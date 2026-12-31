import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { describeButlerRestarts, noteButlerStart } from "../../heart/daemon/butler-restarts"
import { ensureSanctuaryPackageManagedBundle, inspectSanctuaryPackageManagedBundle, managedFilesThatDiffer, migrateSanctuaryPackageManagedBundle, onlyEditedSinceStart, SANCTUARY_PACKAGE_MANAGED_FILES } from "../../heart/daemon/sanctuary-bundle-migration"
import { product } from "../../products/butler"
import { butlerPackageVersion } from "../../products/butler-package"

const RELEASE = path.resolve(__dirname, "../../../deploy/unraid/sanctuary.ouro")
const TOOL = "mcp/media-mcp.mjs"
const PROFILES = "tool-profiles.json"
let home: string
let agentRoot: string

const restore = (file: string): void => {
  fs.mkdirSync(path.dirname(path.join(agentRoot, file)), { recursive: true })
  fs.writeFileSync(path.join(agentRoot, file), fs.readFileSync(path.join(RELEASE, file)))
  fs.chmodSync(path.join(agentRoot, file), 0o600)
}
const edit = (file: string, text: string): void => fs.appendFileSync(path.join(agentRoot, file), text)
/** What he is told about a call that does `change`. */
const told = (change: () => void): string | undefined => {
  const after = product.tools!.resultNote!({ agentName: "butler", agentRoot, name: "shell", args: {} })
  change()
  return after?.()
}

const installed = () => ({ packageRoot: RELEASE, agentRoot, runtimePackageVersion: butlerPackageVersion() })
const at = (file: string): string => path.join(agentRoot, file)
/** Each way a release's file can be. Each clears what was there first. */
const STATES: Record<string, (file: string) => void> = {
  released: restore,
  edited: (file) => { restore(file); edit(file, "\n") },
  "other permissions": (file) => { restore(file); fs.chmodSync(at(file), 0o644) },
  unreadable: (file) => { restore(file); fs.chmodSync(at(file), 0) },
  missing: () => {},
  "a link to the same content": (file) => { fs.copyFileSync(path.join(RELEASE, file), path.join(home, "mine")); fs.symlinkSync(path.join(home, "mine"), at(file)) },
  "a link to nothing": (file) => fs.symlinkSync(path.join(home, "nowhere"), at(file)),
  "a folder": (file) => fs.mkdirSync(at(file)),
}
const put = (file: string, state: string): void => {
  fs.rmSync(at(file), { recursive: true, force: true })
  STATES[state]!(file)
}

describe("what the Butler is told when he edits one of his release's files (#480)", () => {
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-edit-note-")))
    agentRoot = path.join(home, "butler.ouro")
    fs.mkdirSync(path.join(home, ".ouro-cli"))
    vi.stubEnv("HOME", home)
    fs.mkdirSync(agentRoot)
    ensureSanctuaryPackageManagedBundle(installed())
    noteButlerStart({ version: "1.0.0", differs: [], at: Date.now() - 60_000 })
  })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })

  it("says whose the file is, that the change won't last and where a lasting fix goes", () => {
    const note = told(() => edit(TOOL, "\n// mine"))
    expect(note).toContain(`${TOOL} (changed): not as your release installed it.`)
    expect(note).toContain(`this won't last: your next restart or update puts the release's copy back. The release's copy: ${RELEASE}.`)
    expect(note).toContain("send it with report_failure, or open an issue at https://github.com/ourostack/butler/issues")
    expect(note).toContain("That page is public, so leave out names, titles and anything else about this house")
    expect(note).not.toContain("health check")
    expect(note!.length).toBeLessThan(1_000)
  })

  it("says it again for each further edit, and only about the files that call changed", () => {
    told(() => edit(TOOL, "\n// one"))
    expect(told(() => edit(TOOL, "\n// two"))).toContain(TOOL)
    const note = told(() => edit(PROFILES, "\n"))
    expect(note).toContain(PROFILES)
    expect(note).not.toContain(TOOL)
    expect(told(() => { edit(TOOL, "\n// three"); fs.chmodSync(path.join(agentRoot, PROFILES), 0o644) })).toMatch(/tool-profiles\.json \(changed\).*: not as your release installed them\. They belong .* copies back/)
  })

  it("says nothing when no such file changed, or when the release's copy is back", () => {
    expect(told(() => {})).toBeUndefined()
    expect(told(() => fs.writeFileSync(path.join(agentRoot, "house.md"), "mine"))).toBeUndefined()
    edit(TOOL, "\n// mine")
    expect(told(() => {})).toBeUndefined()
    expect(told(() => restore(TOOL))).toBeUndefined()
  })

  it("warns that a file that's gone gets him restarted", () => {
    const note = told(() => SANCTUARY_PACKAGE_MANAGED_FILES.forEach((file) => fs.rmSync(path.join(agentRoot, file))))
    expect(note).toContain(`${TOOL} (missing)`)
    expect(note).toContain("Your health check fails over this, and then you're restarted. Put them back now: clear what stands at the path")
    expect(note!.length).toBeLessThan(1_000)
  })

  it.each(SANCTUARY_PACKAGE_MANAGED_FILES)("speaks up whenever a call changes how %s stands, and only while it isn't the release's own", (file) => {
    for (const from of Object.keys(STATES)) {
      for (const to of Object.keys(STATES)) {
        put(file, from)
        const note = told(() => { if (from !== to) put(file, to) })
        if (from === to || to === "released") expect(note, `${from} to ${to}`).toBeUndefined()
        else expect(note, `${from} to ${to}`).toContain(`${file} (`)
      }
    }
  })

  it("speaks up when the folder becomes a link, and when a copy lands behind that link", () => {
    expect(told(() => { fs.renameSync(at("mcp"), path.join(home, "mcp")); fs.symlinkSync(path.join(home, "mcp"), at("mcp")) })).toContain(`${TOOL} (behind a link at mcp)`)
    const later = new Date(Date.now() + 5_000)
    expect(told(() => { fs.copyFileSync(path.join(RELEASE, TOOL), at(TOOL)); fs.utimesSync(at(TOOL), later, later) })).toContain(`${TOOL} (behind a link at mcp)`)
    expect(told(() => { fs.rmSync(at("mcp")); fs.writeFileSync(at("mcp"), "") })).toContain(`${TOOL} (mcp isn't a folder)`)
  })

  describe.each([["with no update held", false], ["while an update is held", true]])("%s", (_when, held) => {
    it.each(Object.keys(STATES).filter((state) => state !== "released"))("says of a file that is %s what the health check and the next start really do", (state) => {
      if (held) migrateSanctuaryPackageManagedBundle({ packageRoot: RELEASE, agentRoot, retainRollback: true, rollbackImageId: `sha256:${"1".repeat(64)}`, targetImageId: `sha256:${"9".repeat(64)}` })
      const note = told(() => put(TOOL, state))!
      expect(note.length).toBeLessThan(1_000)
      const passes = onlyEditedSinceStart(inspectSanctuaryPackageManagedBundle(installed()))
      expect(note.includes("Your health check fails over this")).toBe(!passes)
      let back = false
      try { ensureSanctuaryPackageManagedBundle(installed()); back = managedFilesThatDiffer(installed()).length === 0 } catch { /* he doesn't start */ }
      expect(note.includes("your next restart or update puts the release's copy back")).toBe(back)
      expect(note.includes("can't be counted on to mend it")).toBe(!back)
    })
  })

  it("names the other files to put back when the health check fails", () => {
    put(TOOL, "missing")
    expect(told(() => edit(PROFILES, "\n"))).toContain(`Put it back now, and ${TOOL} too:`)
  })

  it("tells him exactly what is left when he puts a file back without its permissions, and nothing to report", () => {
    for (const file of SANCTUARY_PACKAGE_MANAGED_FILES) {
      put(file, "missing")
      const note = told(() => fs.writeFileSync(at(file), fs.readFileSync(path.join(RELEASE, file)), { mode: 0o644 }))
      expect(note).toContain(`${file} (the release's own content, but permissions 0644 where it has 0600)`)
      expect(note).toContain("chmod 600 makes it right; there is nothing to report.")
      expect(note).not.toContain("report_failure")
      expect(told(() => fs.chmodSync(at(file), 0o600))).toBeUndefined()
    }
  })

  it("keeps the edit for an update that comes before the next health check", () => {
    told(() => edit(TOOL, "\n// mine"))
    noteButlerStart({ version: "1.0.1", differs: [], at: Date.now() + 1_000 })
    expect(describeButlerRestarts([], true).join("\n")).toContain(`release files that had been edited before it: ${TOOL} (changed)`)
  })

  it("stays silent where no release puts files in his home", () => {
    fs.rmSync(path.join(home, ".ouro-cli", "butler-starts.json"))
    expect(told(() => edit(TOOL, "\n// mine"))).toBeUndefined()
  })
})

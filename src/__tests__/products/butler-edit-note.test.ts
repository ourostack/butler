import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { describeButlerRestarts, noteButlerStart } from "../../heart/daemon/butler-restarts"
import { ensureSanctuaryPackageManagedBundle, inspectSanctuaryPackageManagedBundle, migrateSanctuaryPackageManagedBundle, onlyEditedSinceStart, SANCTUARY_BUNDLE_ROLLBACK_FILE, SANCTUARY_PACKAGE_MANAGED_FILES } from "../../heart/daemon/sanctuary-bundle-migration"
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
const META = "bundle-meta.json"
const setMeta = (change: Record<string, unknown>): void => fs.writeFileSync(at(META), JSON.stringify({ ...JSON.parse(fs.readFileSync(at(META), "utf8")), ...change }))
/** Each way a folder of release files can be. */
const FOLDERS: Record<string, (folder: string) => void> = {
  "as it was": () => {},
  "closed (0600)": (folder) => fs.chmodSync(at(folder), 0o600),
  "closed (0000)": (folder) => fs.chmodSync(at(folder), 0),
  "a link": (folder) => { fs.renameSync(at(folder), path.join(home, `real-${folder}`)); fs.symlinkSync(path.join(home, `real-${folder}`), at(folder)) },
  "a file": (folder) => { fs.rmSync(at(folder), { recursive: true }); fs.writeFileSync(at(folder), "") },
  "closed (0300)": (folder) => fs.chmodSync(at(folder), 0o300),
  "closed for writing": (folder) => fs.chmodSync(at(folder), 0o500),
  gone: (folder) => fs.rmSync(at(folder), { recursive: true }),
}
const hold = (): void => { migrateSanctuaryPackageManagedBundle({ packageRoot: RELEASE, agentRoot, retainRollback: true, rollbackImageId: `sha256:${"1".repeat(64)}`, targetImageId: `sha256:${"9".repeat(64)}` }) }
const passes = (): boolean => {
  const state = inspectSanctuaryPackageManagedBundle(installed())
  return (state.ok && state.data.ready) || onlyEditedSinceStart(state)
}

const names = (list: string | undefined): string[] => [...(list ?? "").matchAll(/([^\s,]+) \(/gu)].map((match) => match[1]!)
const toMend = (note: string): string[] => names(/keeping what they hold: (.*?\))\./u.exec(note)?.[1])
const toChmod = (note: string): string[] => names(/(?:^| )chmod 600: (.*?\))(?:, and \d+ more)?\./u.exec(note)?.[1])
const toAside = (note: string): string[] => names(/Move these aside: (.*?\))(?:, and \d+ more)?\./u.exec(note)?.[1])
const toReal = (note: string): string[] => names(/with what they held: (.*?\))(?:, and \d+ more)?\./u.exec(note)?.[1])
const toReplace = (note: string): string[] => names(/chmod it 600: (.*?\))(?:, and \d+ more)?\./u.exec(note)?.[1])
let moved = 0
/** Does what the note says and nothing else, or all of it but one step. */
const follow = (note: string, except?: string): void => {
  const aside = (from: string): string => { const to = path.join(home, `aside-${moved++}`); fs.renameSync(from, to); return to }
  const there = (file: string): fs.Stats | undefined => fs.lstatSync(file, { throwIfNoEntry: false })
  for (const named of toMend(note)) {
    if (named === except) continue
    const folder = path.resolve(agentRoot, named)
    if (there(folder)?.isDirectory()) { fs.chmodSync(folder, 0o700); continue }
    const old = there(folder) && aside(folder)
    if (old && fs.statSync(old, { throwIfNoEntry: false })?.isDirectory()) fs.renameSync(fs.realpathSync(old), folder)
    else fs.mkdirSync(folder)
    fs.chmodSync(folder, 0o700)
  }
  for (const file of toChmod(note)) if (file !== except) fs.chmodSync(at(file), 0o600)
  for (const file of toReal(note)) {
    const content = fs.statSync(at(file), { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(at(file)) : recordedContent(file)
    aside(at(file))
    fs.writeFileSync(at(file), content, { mode: 0o600 })
  }
  for (const file of toAside(note)) aside(at(file))
  for (const file of toReplace(note)) {
    if (file === except) continue
    if (there(at(file))) aside(at(file))
    fs.copyFileSync(path.join(RELEASE, file), at(file))
    fs.chmodSync(at(file), 0o600)
  }
}

/** The install's own files that an update rewrites, because they name his home's other path. */
const REWRITTEN = ["agent.json", "state/replay-client/provision.json", "state/attachments/recent.json", "skills/films.md", "house/HOUSE.md"]
const REWRITTEN_FOLDERS = ["skills", "house", "state", "state/replay-client", "state/attachments"]
const rewriteOnHold = (): void => {
  for (const folder of REWRITTEN_FOLDERS) fs.mkdirSync(at(folder))
  for (const file of REWRITTEN) fs.writeFileSync(at(file), JSON.stringify({ at: "/home/ouro/AgentBundles/sanctuary.ouro", file }))
}
/** What the update's record has of a file. */
const recordedContent = (file: string): Buffer => Buffer.from((JSON.parse(fs.readFileSync(at(SANCTUARY_BUNDLE_ROLLBACK_FILE), "utf8")) as { files: { relative: string; contentBase64: string }[] }).files.find((one) => one.relative === file)!.contentBase64, "base64")
const link = (item: string): void => {
  const to = path.join(home, `mine-${item.replace(/\//gu, "-")}`)
  fs.renameSync(at(item), to)
  fs.symlinkSync(to, at(item))
}

describe("what the Butler is told when he edits one of his release's files (#480)", () => {
  const newHome = (): void => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-edit-note-")))
    agentRoot = path.join(home, "butler.ouro")
    fs.mkdirSync(path.join(home, ".ouro-cli"))
    vi.stubEnv("HOME", home)
    fs.mkdirSync(agentRoot)
    ensureSanctuaryPackageManagedBundle(installed())
    noteButlerStart({ version: "1.0.0", differs: [], at: Date.now() - 60_000 })
  }
  const clear = (): void => {
    vi.unstubAllEnvs()
    for (const folder of ["", "mcp", "habits", "awaiting", "product", ...REWRITTEN_FOLDERS]) if (fs.existsSync(at(folder)) && fs.lstatSync(at(folder)).isDirectory()) fs.chmodSync(at(folder), 0o700)
    fs.rmSync(home, { recursive: true, force: true })
  }
  beforeEach(newHome)
  afterEach(clear)

  it("says whose the file is, that the change won't last and where a lasting fix goes", () => {
    const note = told(() => edit(TOOL, "\n// mine"))
    expect(note).toContain(`No longer as your release installed: ${TOOL} (changed).`)
    expect(note).toContain(`The release's files are in ${RELEASE}. You only ever start with the release's files, so a change to them won't last.`)
    expect(note).toContain("use report_failure, or open an issue at https://github.com/ourostack/butler/issues")
    expect(note).toContain("That page is public: leave out names, titles and anything else about this house")
    expect(note).not.toContain("health check")
    expect(note!.length).toBeLessThan(1_000)
  })

  it("says it again for each further edit, and only about the files that call changed", () => {
    told(() => edit(TOOL, "\n// one"))
    expect(told(() => edit(TOOL, "\n// two"))).toContain(TOOL)
    const note = told(() => edit(PROFILES, "\n"))
    expect(note).toContain(PROFILES)
    expect(note).not.toContain(TOOL)
    expect(told(() => { edit(TOOL, "\n// three"); fs.chmodSync(path.join(agentRoot, PROFILES), 0o644) })).toContain(`No longer as your release installed: ${PROFILES} (changed), ${TOOL} (changed).`)
  })

  it("says nothing when no such file changed, or when the release's copy is back", () => {
    expect(told(() => {})).toBeUndefined()
    expect(told(() => fs.writeFileSync(path.join(agentRoot, "house.md"), "mine"))).toBeUndefined()
    edit(TOOL, "\n// mine")
    expect(told(() => {})).toBeUndefined()
    expect(told(() => restore(TOOL))).toBeUndefined()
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
    expect(told(() => FOLDERS["a link"]!("mcp"))).toContain("keeping what they hold: mcp (a link).")
    expect(told(() => edit(TOOL, "\n"))).toContain("keeping what they hold: mcp (a link).")
    expect(told(() => { fs.rmSync(at("mcp")); fs.writeFileSync(at("mcp"), "") })).toContain("keeping what they hold: mcp (not a folder).")
  })

  describe.each([["with no update held", false], ["while an update is held", true]])("%s", (_when, held) => {
    /** Does all he is told, call after call, checking each note against what the health check really does. */
    const settle = (first: string, what: string): void => {
      let note: string | undefined = first
      for (let round = 0; note; round += 1) {
        const why = `${what}, note ${round + 1}: ${note}`
        expect(round, why).toBeLessThan(5)
        expect(note.length, why).toBeLessThanOrEqual(1_000)
        if (note.includes("https://github.com")) expect(note, why).toMatch(/That page is public: leave out names, titles and anything else about this house\.$/u)
        expect(note.includes("Your health check fails now"), why).toBe(!passes())
        expect(note, why).not.toContain("sanctuary_get_install_state")
        expect([...toMend(note), ...toChmod(note), ...toReal(note), ...toAside(note), ...toReplace(note)].length > 0, why).toBe(!passes())
        if (passes()) break
        const said = note
        note = told(() => follow(said))
      }
      expect(passes(), `${what}: ${first}`).toBe(true)
    }
    const check = (change: () => void, what: string, alreadyHeld = false): string => {
      if (held && !alreadyHeld) hold()
      const first = told(change)!
      expect(first, what).toBeDefined()
      settle(first, what)
      return first
    }

    it.each(Object.keys(STATES).filter((state) => state !== "released"))("tells him how to pass the health check again when a file is %s", (state) => {
      check(() => put(TOOL, state), state)
    })

    it.each(Object.keys(FOLDERS).filter((state) => state !== "as it was" && state !== "closed for writing"))("and when a folder of release files is %s", (state) => {
      expect(check(() => FOLDERS[state]!("mcp"), state)).toContain("First make these real folders with chmod 700, keeping what they hold: mcp (")
    })

    it("and when a file has to go into a folder he can't write in", () => {
      expect(check(() => { put(TOOL, "missing"); fs.chmodSync(at("mcp"), 0o500) }, "closed for writing")).toContain("keeping what they hold: mcp (permissions 0500).")
    })

    it.each<[string, () => void]>([
      ["is gone", () => fs.rmSync(at(META))],
      ["has other permissions", () => fs.chmodSync(at(META), 0o644)],
      ["has another version", () => setMeta({ runtimeVersion: "0.0.1" })],
      ["isn't JSON", () => fs.writeFileSync(at(META), "{")],
      ["is null", () => fs.writeFileSync(at(META), "null")],
    ])("and when bundle-meta.json %s", (what, change) => {
      expect(check(change, what)).toContain(`${META} (`)
    })

    it("and when he changes the permissions of everything in his home", () => {
      const all = [...SANCTUARY_PACKAGE_MANAGED_FILES, META, ...(held ? [SANCTUARY_BUNDLE_ROLLBACK_FILE] : [])]
      if (held) hold()
      const note = check(() => all.forEach((file) => fs.chmodSync(at(file), 0o644)), "chmod -R", true)
      expect(toChmod(note)).toEqual(held ? all : [META])
    })

    it.each(["", "mcp", "habits", "awaiting", "product"].flatMap((folder) => [0, 0o300, ...(folder === "product" ? [] : [0o600])].map((mode) => [folder || "his home", mode.toString(8), folder, mode] as const)))("and when %s has permissions 0%s, keeping the edits the check allows", (_folder, _mode, folder, mode) => {
      edit(TOOL, "\n// mine")
      const note = check(() => { if (folder === "product") fs.mkdirSync(at("product")); fs.chmodSync(at(folder), mode) }, folder)
      expect([toMend(note), toChmod(note), toReplace(note)].map((list) => list.filter((item) => !(held && item === TOOL)))).toEqual([[folder || agentRoot], [], []])
      if (!held) expect(fs.readFileSync(at(TOOL), "utf8")).toContain("// mine")
    })

    it("and doesn't name product when it can be listed, which is all the check needs", () => {
      fs.mkdirSync(at("product"))
      if (held) hold()
      expect(told(() => fs.chmodSync(at("product"), 0o600))).toBeUndefined()
      expect(passes()).toBe(true)
      expect(toMend(told(() => put(TOOL, "missing"))!)).toEqual([])
    })

    it("in as many notes as it takes when everything is wrong at once", () => {
      fs.mkdirSync(at("product"))
      if (held) hold()
      const all = (state: string) => (): void => {
        for (const file of SANCTUARY_PACKAGE_MANAGED_FILES) put(file, state)
        for (const file of [META, "product", ...(held ? [SANCTUARY_BUNDLE_ROLLBACK_FILE] : [])]) fs.chmodSync(at(file), 0)
        for (const folder of ["mcp", "habits", "awaiting", ""]) fs.chmodSync(at(folder), 0o500)
      }
      const note = check(all("a folder"), "everything", true)
      expect(note).toContain("If more is wrong, the result of the call that does this says so.")
    })

    it.each(["a link", "a file"])("and when mcp is %s in a home he can't write in", (state) => {
      expect(toMend(check(() => { FOLDERS[state]!("mcp"); fs.chmodSync(agentRoot, 0o500) }, state))).toEqual([agentRoot, "mcp"])
    })

    it("and still names every file the call edited when the steps don't all fit", () => {
      fs.mkdirSync(at("product"))
      const edited = SANCTUARY_PACKAGE_MANAGED_FILES.filter((file) => file !== TOOL)
      if (held) hold()
      const first = told(() => {
        for (const file of edited) edit(file, "\n")
        for (const file of [TOOL, META]) put(file, "a folder")
        for (const [folder, mode] of [["product", 0], ["mcp", 0o500], ["", 0o500]] as const) fs.chmodSync(at(folder), mode)
      })!
      for (const file of [...edited, TOOL, META]) expect(first).toContain(file)
      expect(first).toContain("You only ever start with the release's files")
      settle(first, "every file")
    })

    it.each([["his folders are closed for writing", false], ["so are those of the files an update rewrote, which are links", true]])("and names every file the call changed when %s", (what, more) => {
      rewriteOnHold()
      if (held) hold()
      const first = told(() => {
        for (const file of SANCTUARY_PACKAGE_MANAGED_FILES) edit(file, "\n")
        put(META, "a folder")
        if (more) {
          REWRITTEN.forEach(link)
          for (const folder of [...REWRITTEN_FOLDERS].reverse()) fs.chmodSync(at(folder), 0o500)
        }
        for (const folder of ["mcp", "habits", "awaiting", ""]) fs.chmodSync(at(folder), 0o500)
      })!
      for (const file of [...SANCTUARY_PACKAGE_MANAGED_FILES, META]) expect(first).toContain(file)
      settle(first, what)
    })

    it.each(REWRITTEN)("and when %s, which the update rewrote, or a folder above it becomes a link, keeping what he had", (file) => {
      for (let linked = file; linked !== "."; linked = path.dirname(linked)) {
        for (const missing of [false, true]) {
          clear(); newHome()
          rewriteOnHold()
          if (held) hold()
          expect(told(() => edit(file, "\n"))).toBeUndefined()
          const had = fs.readFileSync(at(file), "utf8")
          const change = (): void => { link(linked); if (missing) put(TOOL, "missing") }
          if (!held && !missing) { expect(told(change)).toBeUndefined(); expect(passes()).toBe(true); continue }
          const note = check(change, linked, true)
          expect([toReal(note), toMend(note), toAside(note)]).toEqual([held && linked === file ? [file] : [], held && linked !== file ? [linked] : [], []])
          expect(fs.readFileSync(at(file), "utf8")).toBe(had)
        }
      }
    })

    it.each(REWRITTEN_FOLDERS)("and when %s, which holds a file the update rewrote, becomes a file", (folder) => {
      rewriteOnHold()
      if (held) hold()
      const change = (): void => { FOLDERS["a file"]!(folder); put(TOOL, "missing") }
      expect(toMend(check(change, folder, true))).toEqual(held ? [folder] : [])
    })

    it.each(["mcp", ""].flatMap((folder) => ["a link", "closed (0300)", "closed (0600)", "closed (0000)"].filter((state) => folder || state !== "a link").map((state) => [folder || "his home", state, folder] as const)))("and still tells all of an edit when the same call leaves %s %s", (_folder, state, folder) => {
      if (held) hold()
      let note = told(() => { edit(TOOL, "\n// mine"); FOLDERS[state]!(folder) }), all = ""
      for (let round = 0; note; round += 1) {
        expect(round).toBeLessThan(5)
        all += note
        const said: string = note
        note = passes() ? undefined : told(() => follow(said))
      }
      expect(passes()).toBe(true)
      for (const words of [`${TOOL} (changed)`, "won't last", "report_failure"]) expect(all).toContain(words)
    })

    it("and says nothing of a write to his own files, even while the check fails", () => {
      rewriteOnHold()
      if (held) hold()
      put(TOOL, "missing")
      for (const file of REWRITTEN) {
        expect(told(() => edit(file, "\n"))).toBeUndefined()
        expect(told(() => { fs.writeFileSync(at("new"), "mine"); fs.renameSync(at("new"), at(file)) })).toBeUndefined()
        expect(told(() => fs.rmSync(at(file)))).toBeUndefined()
        expect(told(() => fs.writeFileSync(at(file), "mine"))).toBeUndefined()
      }
    })

    it.each(["alone", "with a file missing"])("and when product/PRODUCT.md is a link or a folder, %s", (which) => {
      for (const make of [() => fs.symlinkSync("nowhere", at("product/PRODUCT.md")), () => fs.mkdirSync(at("product/PRODUCT.md"))]) {
        clear(); newHome()
        fs.mkdirSync(at("product"))
        if (held) hold()
        const change = (): void => { make(); if (which !== "alone") put(TOOL, "missing") }
        if (!held && which === "alone") { expect(told(change)).toBeUndefined(); expect(passes()).toBe(true); continue }
        expect(toAside(check(change, which, true))).toEqual(held ? ["product/PRODUCT.md"] : [])
      }
    })

    it("and when product is a file", () => {
      expect(toMend(check(() => { edit(TOOL, "\n"); fs.writeFileSync(at("product"), "") }, "product"))).toEqual(["product"])
    })

    it("and when he can no longer read a file he edited, which is only opened again", () => {
      edit(TOOL, "\n// mine")
      const note = check(() => fs.chmodSync(at(TOOL), 0), "closed file")
      expect([toChmod(note), toReplace(note)]).toEqual([[TOOL], []])
      if (!held) expect(fs.readFileSync(at(TOOL), "utf8")).toContain("// mine")
    })

    it("and names nothing the check would pass without", () => {
      const change = (): void => { put(TOOL, "missing"); put(PROFILES, "a link to the same content"); put("habits/sanctuary-health.md", "unreadable"); FOLDERS["closed (0600)"]!("awaiting"); fs.chmodSync(at(META), 0o644) }
      const steps = [["awaiting"], ["habits/sanctuary-health.md", META], [PROFILES, TOOL]]
      for (const except of steps.flat()) {
        clear(); newHome()
        if (held) hold()
        const note = told(change)!
        expect([toMend(note), toChmod(note), toReplace(note)]).toEqual(steps)
        follow(note, except)
        expect(passes(), except).toBe(false)
      }
    })

    it("and for any mix of these, in one call or two, in at most 1,000 characters", () => {
      let seed = 480
      const pick = <T>(list: T[]): T => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return list[Math.floor(seed / 65_536) % list.length]! }
      for (let round = 0; round < 60; round += 1) {
        if (round) { clear(); newHome() }
        const states = SANCTUARY_PACKAGE_MANAGED_FILES.map((file) => [file, pick(Object.keys(STATES))] as const)
        const folders = ["mcp", "habits", "awaiting"].map((folder) => [folder, pick([...Object.keys(FOLDERS), "as it was", "as it was", "as it was"])] as const)
        const meta = pick(["released", "missing", "other permissions", "a folder", "a link to nothing", "unreadable"])
        const first = (): void => { for (const [file, state] of states) put(file, state); put(META, meta) }
        const second = (): void => { for (const [folder, state] of folders) FOLDERS[state]!(folder); fs.appendFileSync(at("provider-readiness.json.mine"), "") }
        const what = JSON.stringify({ states, folders, meta })
        if (states.every(([, state]) => state === "released") && meta === "released") continue
        if (round % 2) { check(() => { first(); second() }, what); continue }
        if (held) hold()
        told(first)
        const note = told(second)
        if (note) settle(note, what)
        else if (!passes()) expect(folders.map(([, state]) => state), what).toEqual(["as it was", "as it was", "as it was"])
      }
    }, 30_000)
  })

  it("leaves his harmless edits alone when another file fails the health check", () => {
    put(TOOL, "missing")
    const note = told(() => edit(PROFILES, "\n"))!
    expect(note).toContain(`No longer as your release installed: ${PROFILES} (changed).`)
    expect([toChmod(note), toReplace(note)]).toEqual([[], [TOOL]])
    // And says what is left when a call puts back only one of two.
    put(PROFILES, "missing")
    const left = told(() => restore(PROFILES))!
    expect([toChmod(left), toReplace(left)]).toEqual([[], [TOOL]])
    expect(left).not.toContain("report_failure")
  })

  it("says nothing of a change to bundle-meta.json that the health check lets be", () => {
    expect(told(() => setMeta({ previousRuntimeVersion: "0.0.1" }))).toBeUndefined()
    put(TOOL, "missing")
    expect(toReplace(told(() => setMeta({ previousRuntimeVersion: "0.0.2" }))!)).toEqual([TOOL])
    restore(TOOL)
    fs.writeFileSync(at(META), "{")
    expect(toReplace(told(() => fs.writeFileSync(at(META), "{{"))!)).toEqual([META])
  })

  it("asks for no report over permissions alone", () => {
    const note = told(() => fs.chmodSync(at(TOOL), 0o644))
    expect(note).toContain(`${TOOL} (permissions 0644)`)
    expect(note).not.toContain("report_failure")
    expect(told(() => fs.chmodSync(at(TOOL), 0o600))).toBeUndefined()
  })

  it.each<[string, boolean, () => void]>([
    ["a folder", true, () => fs.mkdirSync(path.join(home, "elsewhere"))],
    ["nothing", true, () => {}],
    ["a file", false, () => fs.writeFileSync(path.join(home, "elsewhere"), "")],
    ["a folder he can't list", false, () => fs.mkdirSync(path.join(home, "elsewhere"), { mode: 0o300 })],
  ])("names a link at product that leads to %s only when the health check minds it", (_to, fine, make) => {
    const link = (): void => { make(); fs.symlinkSync(path.join(home, "elsewhere"), at("product")) }
    link()
    expect(passes()).toBe(fine)
    expect(toMend(told(() => put(TOOL, "missing"))!)).toEqual(fine ? [] : ["product"])
    clear(); newHome()
    hold()
    const note = told(link)!
    expect(toMend(note)).toEqual(["product"])
    follow(note)
    expect(passes()).toBe(true)
  })

  it.each<[string, string, number]>([["his home", "", 0o600], ["his home", "", 0], ["the update's record", SANCTUARY_BUNDLE_ROLLBACK_FILE, 0]])("names what a held update minds once %s can be read again", (_what, closed, mode) => {
    for (const linked of ["agent.json", "skills"]) {
      clear(); newHome()
      rewriteOnHold()
      hold()
      const first = told(() => { link(linked); fs.chmodSync(at(closed), mode) })!
      const second = told(() => follow(first))!
      expect([...toReal(second), ...toMend(second)]).toEqual([linked])
      expect(first + second).not.toContain("sanctuary_get_install_state")
      expect(told(() => follow(second))).toBeUndefined()
      expect(passes()).toBe(true)
    }
  })

  it("says where to find what his own files held when nothing is where they were", () => {
    rewriteOnHold()
    hold()
    const gone = (item: string, make: () => void): string => told(() => { fs.renameSync(at(item), path.join(home, "gone")); make() })!
    for (const file of REWRITTEN) {
      for (const make of [() => fs.symlinkSync("nowhere", at(file)), () => fs.mkdirSync(at(file))]) {
        const note = gone(file, make)
        expect(note).toContain(`${SANCTUARY_BUNDLE_ROLLBACK_FILE} has it from before the update`)
        follow(note)
        expect(passes()).toBe(true)
        expect(fs.readFileSync(at(file), "utf8")).toContain(file)
        fs.rmSync(path.join(home, "gone"))
      }
    }
    for (const folder of REWRITTEN_FOLDERS.filter((item) => item !== "state")) {
      const note = gone(folder, () => fs.symlinkSync("nowhere", at(folder)))
      expect(note).toContain(`${folder} (a link to nothing)`)
      expect(note).toContain(`${SANCTUARY_BUNDLE_ROLLBACK_FILE} has it from before the update`)
      fs.rmSync(at(folder))
      fs.renameSync(path.join(home, "gone"), at(folder))
    }
    expect(told(() => link("agent.json"))).not.toContain("from before the update")
  })

  it("gives him a step even when one name takes up most of the note", () => {
    rewriteOnHold()
    const long = `skills/${"a".repeat(170)}.md`
    fs.copyFileSync(at("skills/films.md"), at(long))
    hold()
    const note = told(() => { for (const file of SANCTUARY_PACKAGE_MANAGED_FILES) edit(file, "\n"); link(long) })!
    expect(note.length).toBeLessThanOrEqual(1_000)
    for (const file of [...SANCTUARY_PACKAGE_MANAGED_FILES, long]) expect(note).toContain(file)
    expect(toReal(note)).toEqual([long])
  })

  it("lists a folder before the folders in it", () => {
    for (const folder of ["state/attachments", "state/replay-client"]) {
      clear(); newHome()
      rewriteOnHold()
      hold()
      const note = told(() => { link(folder); fs.chmodSync(at("state"), 0o500) })!
      expect(toMend(note)).toEqual(["state", folder])
      follow(note)
      expect(passes()).toBe(true)
    }
  })

  it("says that something else is wrong when the update's record is damaged", () => {
    hold()
    fs.writeFileSync(at(SANCTUARY_BUNDLE_ROLLBACK_FILE), "{")
    expect(told(() => put(TOOL, "missing"))).toContain("Something else fails it too: see sanctuary_get_install_state.")
  })

  it("says nothing of an edited file when only a folder's permissions changed and the check passes", () => {
    edit(TOOL, "\n// mine")
    for (const [folder, mode] of [["mcp", 0o755], ["mcp", 0o500], ["", 0o750]] as const) expect(told(() => fs.chmodSync(at(folder), mode)), folder).toBeUndefined()
  })

  it("points at the update when that is in the way too", () => {
    hold()
    fs.renameSync(at(SANCTUARY_BUNDLE_ROLLBACK_FILE), at(`${SANCTUARY_BUNDLE_ROLLBACK_FILE}.committing`))
    const note = told(() => put(TOOL, "missing"))!
    expect(note).toContain("Something else fails it too: see sanctuary_get_install_state.")
    expect(note.length).toBeLessThanOrEqual(1_000)
    expect(told(() => restore(TOOL))).toContain("Something else fails it: see sanctuary_get_install_state.")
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

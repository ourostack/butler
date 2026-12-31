import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { describeButlerRestarts, noteButlerStart } from "../../heart/daemon/butler-restarts"
import { SANCTUARY_PACKAGE_MANAGED_FILES } from "../../heart/daemon/sanctuary-bundle-migration"
import { product } from "../../products/butler"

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

describe("what the Butler is told when he edits one of his release's files (#480)", () => {
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-edit-note-")))
    agentRoot = path.join(home, "butler.ouro")
    fs.mkdirSync(path.join(home, ".ouro-cli"))
    vi.stubEnv("HOME", home)
    SANCTUARY_PACKAGE_MANAGED_FILES.forEach(restore)
    noteButlerStart({ version: "1.0.0", differs: [], at: Date.now() - 60_000 })
  })
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })

  it("says whose the file is, that the change won't last and where a lasting fix goes", () => {
    const note = told(() => edit(TOOL, "\n// mine"))
    expect(note).toContain(`${TOOL} (changed): not as your release installed it.`)
    expect(note).toContain(`your next restart or update puts the release's copy back, from ${RELEASE}.`)
    expect(note).toContain("send it with report_failure, or open an issue at https://github.com/ourostack/butler/issues")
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
    expect(note).toContain("Your health check fails while one of these is missing or unreadable, and then you're restarted: put it back now.")
    expect(note!.length).toBeLessThan(1_000)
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

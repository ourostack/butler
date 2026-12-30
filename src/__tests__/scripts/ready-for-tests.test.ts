import { execFileSync, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const script = path.resolve(import.meta.dirname, "../../../scripts/ready-for-tests.mjs")

describe("getting a checkout ready for its tests (#378)", () => {
  let at: string
  let root: string
  let env: NodeJS.ProcessEnv
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim()
  const lock = (version: string, more = {}) => fs.writeFileSync(path.join(root, "package-lock.json"), JSON.stringify({ packages: { "node_modules/@ouro.bot/cli": { version }, ...more } }))
  const pin = (version: string) => {
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@ouro.bot/cli": version } }))
    lock(version)
  }
  const ready = () => {
    fs.writeFileSync(path.join(at, "installs"), "")
    const run = spawnSync(process.execPath, [path.join(root, "scripts/ready-for-tests.mjs")], { encoding: "utf8", env })
    const installs = fs.readFileSync(path.join(at, "installs"), "utf8").split("\n").filter(Boolean).map((line) => path.relative(fs.realpathSync(root), line))
    return { ...run, installs }
  }
  const source = () => fs.readFileSync(path.join(root, ".harness/version.txt"), "utf8")
  const offline = () => fs.rmSync(path.join(at, "harness"), { recursive: true })

  beforeEach(() => {
    at = fs.mkdtempSync(path.join(os.tmpdir(), "ready-"))
    root = path.join(at, "butler")
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true })
    fs.copyFileSync(script, path.join(root, "scripts/ready-for-tests.mjs"))
    git(root, "init", "--quiet")
    git(root, "add", ".")
    git(root, "commit", "--quiet", "--message", "butler")
    const harness = path.join(at, "harness")
    fs.mkdirSync(harness)
    git(harness, "init", "--quiet")
    for (const version of ["1", "2"]) {
      fs.writeFileSync(path.join(harness, "version.txt"), version)
      fs.writeFileSync(path.join(harness, "package-lock.json"), `harness ${version}`)
      git(harness, "add", ".")
      git(harness, "commit", "--quiet", "--message", version)
      git(harness, "tag", `v${version}`)
    }
    // Stands in for npm: clears node_modules as `npm ci` does, and notes where it ran.
    const bin = path.join(at, "bin")
    fs.mkdirSync(bin)
    fs.writeFileSync(path.join(bin, "npm"), `#!/bin/sh\npwd -P >> "${at}/installs"\nrm -rf node_modules\nmkdir node_modules\ncp package-lock.json node_modules/.package-lock.json\n[ ! -e "${at}/npm-breaks" ]\n`, { mode: 0o755 })
    env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.file://${harness}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/ourostack/ouroboros" }
    pin("1")
  })
  afterEach(() => fs.rmSync(at, { recursive: true, force: true }))

  it("fetches the pinned harness and both sets of packages once, then needs no network", () => {
    expect(ready()).toMatchObject({ status: 0, installs: ["", ".harness"] })
    expect(source()).toBe("1")
    offline()
    expect(ready()).toMatchObject({ status: 0, installs: [] })
  })

  it("follows the pin when it moves, and back again", () => {
    ready()
    pin("2")
    expect(ready()).toMatchObject({ status: 0, installs: ["", ".harness"] })
    expect(source()).toBe("2")
    pin("1")
    offline()
    expect(ready()).toMatchObject({ status: 0, installs: ["", ".harness"] })
    expect(source()).toBe("1")
  })

  it("installs this repository's packages again when its own lock file moves", () => {
    ready()
    lock("1", { "node_modules/other": { version: "2" } })
    expect(ready()).toMatchObject({ status: 0, installs: [""] })
  })

  it("installs again when someone installed something else since, even with the lock file put back", () => {
    ready()
    for (const directory of ["", ".harness"]) {
      fs.writeFileSync(path.join(root, directory, "node_modules/.package-lock.json"), "something else")
      expect(ready()).toMatchObject({ status: 0, installs: [directory] })
    }
  })

  it("isn't ready when the pin moved without its lock file, and says what to run", () => {
    ready()
    pin("2")
    lock("1")
    const run = ready()
    expect(run).toMatchObject({ status: 1, installs: [] })
    expect(run.stderr).toContain("npm install")
    expect(source()).toBe("1")
  })

  it("gets another checkout ready when given it, for a branch that doesn't have the script", () => {
    const branch = path.join(at, "older")
    fs.mkdirSync(branch)
    for (const name of ["package.json", "package-lock.json"]) fs.copyFileSync(path.join(root, name), path.join(branch, name))
    expect(spawnSync(process.execPath, [path.join(root, "scripts/ready-for-tests.mjs"), "."], { cwd: branch, env }).status).toBe(0)
    expect(fs.readFileSync(path.join(branch, ".harness/version.txt"), "utf8")).toBe("1")
    expect(fs.existsSync(path.join(root, ".harness"))).toBe(false)
  })

  const inHarness = (...parts: string[]) => path.join(root, ".harness", ...parts)
  it.each<[string, () => void]>([
    ["files and no .git", () => fs.rmSync(inHarness(".git"), { recursive: true })],
    ["an empty .git", () => { fs.rmSync(inHarness(".git"), { recursive: true }); fs.mkdirSync(inHarness(".git")) }],
    ["a half-deleted .git", () => fs.rmSync(inHarness(".git/HEAD"))],
    ["a .git that points nowhere", () => { fs.rmSync(inHarness(".git"), { recursive: true }); fs.writeFileSync(inHarness(".git"), "gitdir: /nowhere") }],
    ["a checkout stopped partway", () => { fs.rmSync(inHarness(".git/index")); git(inHarness(), "update-ref", "--no-deref", "-d", "HEAD") }],
    ["a lock left by a stopped git", () => { fs.writeFileSync(inHarness(".git/index.lock"), ""); pin("2") }],
  ])("%s: leaves this repository alone, and one instruction gets it ready", (_, leave) => {
    ready()
    leave()
    const outer = () => [git(root, "rev-parse", "HEAD"), git(root, "tag"), git(root, "status", "--porcelain")]
    const before = outer()
    const run = ready()
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("delete .harness, and run this again")
    expect(outer()).toEqual(before)
    fs.rmSync(inHarness(), { recursive: true })
    expect(ready().status).toBe(0)
  })

  it.each([["edited", () => fs.writeFileSync(inHarness("version.txt"), "mine")], ["deleted", () => fs.rmSync(inHarness("version.txt"))]] as const)("says so when the harness's source was %s, and leaves it", (_, change) => {
    ready()
    change()
    const run = ready()
    expect(run).toMatchObject({ status: 0, installs: [] })
    expect(run.stderr).toContain("version.txt")
    expect(run.stdout).toContain("and the changes above")
    expect(git(inHarness(), "status", "--porcelain", "--untracked-files=no")).toContain("version.txt")
  })

  it("reports untracked harness source without removing it", () => {
    ready()
    fs.mkdirSync(inHarness("src"))
    fs.writeFileSync(inHarness("src", "extra.ts"), "export const extra = true")
    const run = ready()
    expect(run).toMatchObject({ status: 0, installs: [] })
    expect(run.stderr).toContain("src/extra.ts")
    expect(run.stdout).toContain("and the changes above")
    expect(fs.existsSync(inHarness("src", "extra.ts"))).toBe(true)
  })

  it("finishes what a stopped setup left", () => {
    fs.mkdirSync(path.join(root, ".harness"))
    fs.writeFileSync(path.join(at, "npm-breaks"), "")
    expect(ready()).toMatchObject({ status: 1, installs: [""] })
    fs.rmSync(path.join(at, "npm-breaks"))
    expect(ready()).toMatchObject({ status: 0, installs: ["", ".harness"] })
    fs.rmSync(path.join(root, ".harness/node_modules"), { recursive: true })
    expect(ready()).toMatchObject({ status: 0, installs: [".harness"] })
  })

  it("takes a harness checked out the old way", () => {
    git(at, "clone", "--quiet", "--branch", "v1", `file://${path.join(at, "harness")}`, path.join(root, ".harness"))
    pin("2")
    expect(ready()).toMatchObject({ status: 0 })
    expect(source()).toBe("2")
  })

  it("says so and fails when it can't get the pinned harness", () => {
    ready()
    pin("3")
    const run = ready()
    expect(run).toMatchObject({ status: 1, installs: [] })
    expect(run.stderr).toContain("Not ready for the tests, which need the harness at v3.")
  })

  it("keeps edits to the harness's source, and says they are in the way", () => {
    ready()
    fs.writeFileSync(path.join(root, ".harness/version.txt"), "mine")
    pin("2")
    const run = ready()
    expect(run.status).toBe(1)
    expect(run.stderr).toContain("version.txt")
    expect(source()).toBe("mine")
  })

  it("never moves a checkout that .harness only links to", () => {
    const linked = path.join(at, "elsewhere")
    git(at, "clone", "--quiet", "--branch", "v1", `file://${path.join(at, "harness")}`, linked)
    fs.symlinkSync(linked, path.join(root, ".harness"))
    expect(ready()).toMatchObject({ status: 0 })
    pin("2")
    const run = ready()
    expect(run.status).toBe(1)
    expect(run.stderr).toContain(".harness is a link")
    expect(source()).toBe("1")
  })
})

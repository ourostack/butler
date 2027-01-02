import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BOOT, CRON, badMoment, logged, look, newerThan, otherWork, readState, reason, turnsOnV2, wire, withLine, writeState } from "../../../deploy/unraid/auto-update.mjs"

const HOUR = 3_600_000
const v = (n: number) => `0.2.0-alpha.${n}`

let folder: string
beforeEach(() => { folder = fs.mkdtempSync(path.join(os.tmpdir(), "auto-update-")) })
afterEach(() => { fs.rmSync(folder, { recursive: true, force: true }) })

/** A pretend server on alpha.10, switched on, with alpha.12 out and tried. */
function server(over: Record<string, unknown> = {}) {
  const at = { ms: Date.parse("2026-12-30T08:00:00.000Z") }
  const did: string[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let state: any = { ...readState("/nowhere"), on: true }
  let live: { version: string; healthy: boolean } | null = { version: v(10), healthy: true }
  let container = 1
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const host: any = {
    now: () => at.ms,
    read: () => state,
    write: (next: unknown) => { state = structuredClone(next) },
    down: () => false,
    unfinished: () => null,
    halfway: () => false,
    live: () => live,
    containers: () => String(container),
    releases: async () => [v(12), v(11), v(10), v(9)],
    tried: async (version: string) => version !== v(11),
    busy: () => null,
    download: async (version: string) => { did.push(`download ${version}`); return "the installer" },
    install: (version: string, installer: string) => { did.push(`install ${version} with ${installer}`); live = { version, healthy: true }; container += 1; return { ok: true, said: "" } },
    settled: async () => live,
    forget: (version: string) => { did.push(`forget ${version}`) },
    tell: (subject: string, text: string) => { did.push(`tell ${subject}: ${text}`); return true },
    ...over,
  }
  return {
    host, did, at,
    get state() { return state }, set state(next) { state = next },
    set live(next: typeof live) { live = next },
    /** An install that leaves this behind. */
    installs(next: typeof live, said: string, touched = true) { host.install = (version: string) => { did.push(`install ${version}`); live = next; if (touched) container += 1; return { ok: false, said } } },
    look: () => look(host),
    get said() { return state.log.map((line: { said: string }) => line.said) },
  }
}

describe("one look for a newer release", () => {
  it("moves to the newest one that was tried, then looks again after six hours", async () => {
    const s = server()
    await s.look()
    expect(s.did).toEqual([`download ${v(12)}`, `install ${v(12)} with the installer`])
    expect(s.said).toEqual([`Moving from ${v(10)} to ${v(12)}.`, `He runs ${v(12)}.`])
    expect(s.state).toMatchObject({ attempt: null, behind: null, waitingSince: null, lookedAt: "2026-12-30T08:00:00.000Z", nextLookAt: "2026-12-30T14:00:00.000Z" })
    s.at.ms += 6 * HOUR - 1
    await s.look()
    expect(s.said).toHaveLength(2)
    s.at.ms += 1
    await s.look()
    expect(s.said.at(-1)).toBe(`He runs ${v(12)}, and nothing newer is out.`)
  })

  it("does nothing while it is off, or while the server is on its way down", async () => {
    const off = server(), down = server({ down: () => true })
    off.state = { ...off.state, on: false }
    for (const s of [off, down]) { await s.look(); expect(s.did).toEqual([]); expect(s.said).toEqual([]) }
  })

  it.each([
    ["other work is unfinished", { unfinished: () => "an update stopped partway and isn't undone yet" }, "Waiting: an update stopped partway and isn't undone yet."],
    ["he isn't there", { live: () => null }, "Waiting: there is no ouro-butler container here that was made from a release."],
    ["GitHub doesn't answer", { releases: async () => { throw new Error("no route") } }, "Waiting: couldn't read the releases (no route)."],
    ["he is busy", { busy: () => "he is in the middle of something" }, `${v(12)} is ready, but he is in the middle of something, so it waits.`],
  ])("waits, and looks again at the next run, when %s", async (_when, over, said) => {
    const s = server(over)
    await s.look()
    s.at.ms += HOUR
    await s.look()
    expect(s.did).toEqual([])
    expect(s.state).toMatchObject({ nextLookAt: null, waitingSince: "2026-12-30T08:00:00.000Z" })
    expect(s.state.log).toEqual([expect.objectContaining({ said, times: 2 })])
  })

  it("looks at everything again after the download, which can take a while", async () => {
    const wrote = server(), off = server(), down = server(), other = server()
    const after = (s: ReturnType<typeof server>, then: () => void) => { s.host.download = async () => { then(); return "" } }
    after(wrote, () => { wrote.host.busy = () => "somebody wrote to him in the last ten minutes" })
    after(off, () => { off.state = { ...off.state, on: false } })
    after(down, () => { down.host.down = () => true })
    after(other, () => { other.host.unfinished = () => "the installer is running" })
    for (const s of [wrote, off, down, other]) { await s.look(); expect(s.did).toEqual([]); expect(s.state.attempt).toBeNull() }
    expect(wrote.said).toEqual([`${v(12)} is ready, but somebody wrote to him in the last ten minutes, so it waits.`])
    expect(other.said).toEqual([`${v(12)} is ready, but the installer is running, so it waits.`])
  })

  it("leaves a release alone that hasn't been tried, and says so", async () => {
    const s = server({ tried: async () => false })
    await s.look()
    expect(s.did).toEqual([])
    expect(s.said).toEqual([`He runs ${v(10)}. ${v(12)} is out, but no newer release has both passed its try on GitHub and not failed here.`])
    expect(s.state.behind).toEqual({ on: v(10), since: "2026-12-30T08:00:00.000Z" })
  })

  it("doesn't try a release that failed here again, and tries the next one", async () => {
    const s = server()
    s.installs({ version: v(10), healthy: true }, "STOPPED: he didn't start.")
    await s.look()
    expect(s.did).toEqual([`download ${v(12)}`, `install ${v(12)}`, `forget ${v(12)}`])
    expect(s.state.failed).toEqual([{ version: v(12), from: v(10), at: "2026-12-30T08:00:00.000Z", why: "STOPPED: he didn't start." }])
    s.did.length = 0
    s.at.ms += 6 * HOUR
    await s.look()
    expect(s.did).toEqual([])
    s.host.releases = async () => [v(13), v(12), v(10)]
    s.at.ms += 6 * HOUR
    await s.look()
    expect(s.did).toEqual([`download ${v(13)}`, `install ${v(13)}`, `forget ${v(13)}`])
    // How long he has been behind is counted from the first look that saw something newer.
    expect(s.state.behind).toEqual({ on: v(10), since: "2026-12-30T08:00:00.000Z" })
    // Once he is past them, they are forgotten.
    s.live = { version: v(13), healthy: true }
    s.at.ms += 6 * HOUR
    await s.look()
    expect(s.state).toMatchObject({ failed: [], behind: null })
  })

  it("tells the owner itself only when he doesn't come back", async () => {
    const s = server()
    s.installs({ version: v(10), healthy: false }, "ROLLBACK FAILED: no space.")
    await s.look()
    expect(s.did[2]).toMatch(/^tell The Butler is not running: Updating him from 0\.2\.0-alpha\.10 to 0\.2\.0-alpha\.12 failed.*recover$/u)
    expect(s.state.failed).toMatchObject([{ version: v(12), told: true }])
    // He was left on the new one, which doesn't run: that is a failure too, and it isn't tried again.
    const stuck = server({ tell: () => false, halfway: () => true })
    stuck.installs({ version: v(12), healthy: false }, "ROLLBACK FAILED: no space.")
    await stuck.look()
    expect(stuck.state.failed).toEqual([{ version: v(12), from: v(10), at: "2026-12-30T08:00:00.000Z", why: "ROLLBACK FAILED: no space." }])
    const gone = server()
    gone.installs(null, "ROLLBACK FAILED: no space.")
    await gone.look()
    expect(gone.did[2]).toContain("tell The Butler is not running")
  })

  it("counts an update as failed while going back isn't finished, however he looks", async () => {
    const well = server({ halfway: () => true }), stopped = server({ halfway: () => true })
    well.installs({ version: v(12), healthy: true }, "ROLLBACK FAILED: it took too long.")
    stopped.installs({ version: v(10), healthy: false }, "ROLLBACK FAILED: it took too long.", false)
    for (const s of [well, stopped]) { await s.look(); expect(s.state.failed).toMatchObject([{ version: v(12), from: v(10) }]) }
    expect(well.did.join()).not.toContain("tell")
    expect(stopped.did[2]).toContain("tell The Butler is not running")
  })

  it("doesn't blame a release for an update that never began", async () => {
    const s = server()
    s.installs({ version: v(10), healthy: true }, "REFUSING: Telegram is not reachable.", false)
    await s.look()
    expect(s.state).toMatchObject({ failed: [], attempt: null, nextLookAt: "2026-12-30T14:00:00.000Z" })
    expect(s.did.at(-1)).toBe(`forget ${v(12)}`)
    expect(s.said.at(-1)).toBe(`Couldn't begin the update to ${v(12)}, and nothing was changed: REFUSING: Telegram is not reachable.`)
    const download = server({ download: async () => { throw new Error("no space left on device") } })
    await download.look()
    expect(download.state).toMatchObject({ failed: [], nextLookAt: "2026-12-30T14:00:00.000Z" })
    expect(download.said).toEqual([`Couldn't download ${v(12)}: no space left on device`])
  })

  it("says so when he moved but the check afterwards found something", async () => {
    const s = server()
    s.installs({ version: v(12), healthy: true }, "FAIL steward policy missing")
    await s.look()
    expect(s.did.at(-1)).toBe(`tell The Butler was updated to ${v(12)}, but the check afterwards found a problem: FAIL steward policy missing`)
    expect(s.state).toMatchObject({ failed: [], attempt: null, behind: null })
    // The update is finished, so nothing will put the old one back by itself.
    const unwell = server()
    unwell.installs({ version: v(12), healthy: false }, "FAIL a check")
    await unwell.look()
    expect(unwell.did.at(-1)).toBe(`tell The Butler isn't running well after an update: He was updated from ${v(10)} to ${v(12)}. If he doesn't answer you, put the old one back: run his installer in the Unraid terminal with --update --version ${v(10)}`)
    expect(unwell.said.at(-1)).toBe(`He runs ${v(12)}, but he isn't well on it: FAIL a check`)
  })

  it("works out how an update ended that was cut off", async () => {
    const attempt = { from: v(10), to: v(12), at: "2026-12-30T07:00:00.000Z" }
    const back = server(), through = server({ live: () => ({ version: v(12), healthy: true }) })
    for (const s of [back, through]) { s.state = { ...s.state, attempt }; await s.look(); expect(s.did).toEqual([]); expect(s.state.attempt).toBeNull() }
    expect(back.state.failed).toMatchObject([{ version: v(12), why: "it was cut off partway." }])
    expect(through.state.failed).toEqual([])
    expect(through.said[0]).toBe(`He runs ${v(12)}, though the run that moved him was cut off.`)
  })
})

describe("what it works from", () => {
  it("orders releases by number and leaves out what isn't one", () => {
    expect(newerThan(v(9), [v(10), "nightly", v(100), "0.2.0", v(9), v(8), "0.10.0-alpha.1"])).toEqual(["0.10.0-alpha.1", "0.2.0", v(100), v(10)])
  })

  it("keeps what it saw, readable for him, and counts a repeated line", () => {
    const file = path.join(folder, "auto-update.json")
    expect(readState(file)).toMatchObject({ on: false, log: [] })
    writeState({ ...readState(file), on: true, log: logged(logged([], "one", "1"), "one", "2") }, file)
    expect(readState(file)).toMatchObject({ on: true, log: [{ at: "1", said: "one", times: 2, last: "2" }] })
    expect(fs.statSync(file).mode & 0o777).toBe(0o644)
    expect(fs.readdirSync(folder)).toEqual(["auto-update.json"])
    fs.writeFileSync(file, "")
    expect(readState(file)).toMatchObject({ on: false, log: [] })
    expect(logged(Array.from({ length: 200 }, (_, i) => ({ at: "1", said: `line ${i}` })), "newest", "2")).toHaveLength(200)
  })

  it("waits for ten quiet minutes and for his turns to end", () => {
    const now = 100 * HOUR, healthy = true
    expect(badMoment({ now, healthy, telegram: now - 599_999, turns: () => 0 })).toBe("somebody wrote to him in the last ten minutes")
    expect(badMoment({ now, healthy, telegram: now - 600_000, turns: () => 1 })).toBe("he is in the middle of something")
    expect(badMoment({ now, healthy, telegram: null, turns: () => 0 })).toBeNull()
    // Not being able to tell is a reason to wait, except when he is down: the next release may be what mends him.
    expect(badMoment({ now, healthy, telegram: null, turns: () => null })).toBe("he can't say whether he is in the middle of something")
    expect(badMoment({ now, healthy: false, telegram: null, turns: () => null })).toBeNull()
  })

  it("reads his turns from the v2 engine only where that is what runs him", () => {
    const says = (stdout: string) => turnsOnV2((() => ({ stdout })) as never)
    expect(says(JSON.stringify({ data: { daemon_running: true, active_turns: [{}, {}] } }))).toBe(2)
    expect(says(JSON.stringify({ data: { daemon_running: false } }))).toBeNull()
    expect(says(JSON.stringify({ data: { daemon_running: true, status: "starting" } }))).toBeNull()
    expect(says("exec: ouro-v2: not found")).toBeNull()
  })

  it("finds in the installer's output why it stopped", () => {
    expect(reason("  ok   image\r\n!! upgrade FAILED: he didn't start\r\n!! rolling back\n\nREFUSING: upgrade rolled back\n\nSTOPPED: the update did not finish\n  FAIL a check\n")).toBe("!! upgrade FAILED: he didn't start REFUSING: upgrade rolled back STOPPED: the update did not finish FAIL a check")
    expect(reason("nothing useful")).toContain("/var/log/ouro-butler-update.log")
  })

  it("sees other work on him by what is running, and lets the older of two looks go on", () => {
    const run = (pid: number, argv: string[], { started = 50, namespace = "pid:[1]" } = {}) => {
      fs.mkdirSync(path.join(folder, `${pid}/ns`), { recursive: true })
      fs.writeFileSync(path.join(folder, `${pid}/cmdline`), argv.join("\0") + "\0")
      fs.writeFileSync(path.join(folder, `${pid}/stat`), `${pid} (a (b) c) S ${Array(18).fill(0).join(" ")} ${started} 0`)
      fs.symlinkSync(namespace, path.join(folder, `${pid}/ns/pid`))
    }
    const stop = (pid: number) => fs.rmSync(path.join(folder, String(pid)), { recursive: true })
    const look = ["/usr/local/bin/node", "/x/deploy/unraid/auto-update.mjs", "run"]
    run(100, look)
    run(99, ["/bin/sh", "-c", CRON.slice(13)])
    run(101, look, { started: 60 })
    run(102, look, { started: 50 })
    run(103, ["node", "/x/auto-update.mjs", "on"], { started: 1 })
    run(104, ["node", "/x/sanctuary-butler-upgrade.mjs", "upgrade"], { namespace: "pid:[2]" })
    fs.mkdirSync(path.join(folder, "105"))
    fs.mkdirSync(path.join(folder, "self"))
    expect(otherWork(folder, 100)).toBeNull()
    run(98, look, { started: 50 })
    expect(otherWork(folder, 100)).toBe("an earlier look is still at work")
    stop(98)
    for (const [argv, what] of [
      [["node", "/x/sanctuary-butler-upgrade.mjs", "upgrade", v(3)], "an install, update or rollback is running"],
      [["node", "/x/sanctuary-authority-root-lifecycle.js", "boot"], "the root service is starting, or undoing an update"],
      [["node", "/x/docker-man-template-transaction.mjs"], "an install is running"],
      [["bash", "/tmp/ouro-butler-install.sh", "--update"], "the installer is running"],
    ] as const) { run(200, [...argv]); expect(otherWork(folder, 100)).toBe(what); stop(200) }
  })
})

describe("the switch", () => {
  it("puts its line in root's crontab and in the file Unraid runs at boot, once, and takes only that out", () => {
    const go = path.join(folder, "go")
    fs.writeFileSync(go, "#!/bin/bash\necho mine\n")
    let table = "0 4 * * * mine\n"
    const run = ((_file: string, [flag]: string[], { input }: { input?: string }) => { if (flag === "-") table = input!; return { status: 0, stdout: table, stderr: "" } }) as never
    wire(true, { go, run })
    wire(true, { go, run })
    expect(table).toBe(`0 4 * * * mine\n${CRON}\n`)
    expect(fs.readFileSync(go, "utf8")).toBe(`#!/bin/bash\necho mine\n${BOOT}\n`)
    wire(false, { go, run })
    expect(table).toBe("0 4 * * * mine\n")
    expect(fs.readFileSync(go, "utf8")).toBe("#!/bin/bash\necho mine\n")
    expect(withLine("", CRON)).toBe(`${CRON}\n`)
  })

  it("never writes over a crontab it couldn't read, and says when it couldn't write one", () => {
    const go = path.join(folder, "go")
    fs.writeFileSync(go, "#!/bin/bash\n")
    const calls: string[] = []
    const crontab = (list: object, save: object) => ((_file: string, [flag]: string[]) => { calls.push(flag!); return flag === "-l" ? list : save }) as never
    expect(() => wire(true, { go, run: crontab({ status: 1, stderr: "permission denied" }, {}) })).toThrow("couldn't read root's crontab: permission denied")
    expect(calls).toEqual(["-l"])
    expect(fs.readFileSync(go, "utf8")).toBe("#!/bin/bash\n")
    wire(true, { go, run: crontab({ status: 1, stderr: "no crontab for root" }, { status: 0 }) })
    expect(() => wire(true, { go, run: crontab({ status: 0, stdout: "" }, { status: 1, stderr: "disk full" }) })).toThrow("couldn't write root's crontab: disk full")
  })

  it("comes back after a reboot with the line Unraid runs at boot", () => {
    const table = path.join(folder, "table"), bin = path.join(folder, "crontab")
    fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = -l ]; then cat ${table} 2>/dev/null; else cat > ${table}.new; mv ${table}.new ${table}; fi\n`, { mode: 0o755 })
    for (const _boot of [1, 2]) expect(spawnSync("/bin/bash", ["-c", BOOT], { env: { PATH: `${folder}:/usr/bin:/bin` } }).status).toBe(0)
    expect(fs.readFileSync(table, "utf8")).toBe(`${CRON}\n`)
  })

  it("does nothing, without a complaint, on a server whose array isn't up", () => {
    const run = spawnSync("/bin/sh", ["-c", CRON.split(" ").slice(5).join(" ")], { encoding: "utf8" })
    expect([run.status, run.stdout, run.stderr]).toEqual([0, "", ""])
  })

  it("says how it is used", () => {
    const run = spawnSync(process.execPath, [path.resolve(__dirname, "../../../deploy/unraid/auto-update.mjs"), "sometimes"], { encoding: "utf8" })
    expect(run.status).toBe(2)
    expect(run.stderr).toContain("Usage: auto-update.mjs <on|off|run>")
  })
})

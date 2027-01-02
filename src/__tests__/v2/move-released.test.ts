import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import { isV2Bundle } from "@harness/heart/daemon/v2-bundle"
import { inspectSanctuaryPackageManagedBundle } from "../../heart/daemon/sanctuary-bundle-migration"
import { backToV1, toV2, type MoveDeps, type MoveRecord } from "../../v2/move"
import { AGENT, depsFor, DID, makeHome, OWNER, put } from "./made-up-home"

// Runs only where a released v2 engine is: scripts/try-move.sh fetches one and names its folder in OURO_V2_BIN.
const programs = process.env.OURO_V2_BIN

describe.skipIf(!programs)("a home moved to the released v2 engine", () => {
  let home: string
  let bundle: string
  let moved: MoveRecord
  const env = () => ({ ...process.env, HOME: home, PATH: `${programs}:${process.env.PATH}` })
  const run = (command: string, args: string[]) => spawnSync(command, args, { encoding: "utf8", env: env() })
  const v2 = (...args: string[]) => {
    const ran = run("ouro-v2", [...args, "--bundle", bundle, "--json"])
    console.log(`ouro-v2 ${args.join(" ")}: exit ${ran.status}\n${ran.stdout.slice(0, 6000)}${ran.stderr.slice(0, 2000)}`)
    return { status: ran.status, answer: ran.stdout ? JSON.parse(ran.stdout) : {} }
  }
  const deps = (): MoveDeps => depsFor(bundle, { now: () => new Date(), run: (command, args) => { const { status, stdout, stderr } = run(command, args); return { status, stdout, stderr } } })

  beforeAll(async () => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-moved-")))
    bundle = makeHome(home)
    fs.rmSync(path.join(bundle, "friends/broken.json"))
    // Everything is long done, so nothing is due while the daemon runs here.
    put(bundle, "state/awaits/house-care-sweep.json", { last_checked: new Date().toISOString() })
    moved = await toV2({ home, agent: AGENT }, deps())
    console.log(JSON.stringify(moved, null, 2))
  }, 120_000)
  afterAll(() => { fs.rmSync(home, { recursive: true, force: true }) })

  it("is one v2 accepts, with nothing of his set aside", () => {
    expect(moved.state).toBe("v2")
    expect(moved.notCarried!.filter(({ what }) => what.startsWith("arc/"))).toEqual([])
    const inspected = v2("bundle", "inspect")
    expect(inspected.status).toBe(0)
    expect(JSON.stringify(inspected.answer)).not.toMatch(/"severity":"error"/u)
    expect(v2("status").status).toBe(0)
    // Nothing runs here, which doctor says. What it says of his files is what counts.
    expect(JSON.stringify(v2("doctor").answer)).not.toMatch(/lane_missing|provider_model_missing|not valid JSON|v1_lock/u)
  })

  it("goes on in the same chat, and finds what was said before it", () => {
    expect(JSON.stringify(v2("sessions").answer)).toContain(`telegram:${OWNER}`)
    expect(JSON.stringify(v2("memory", "search", "made-up folder").answer)).toContain("telegram-history")
    expect(JSON.stringify(v2("obligations").answer)).toContain("made-up part arrives")
  })

  it("keeps his name with other agents", () => {
    const { stdout, stderr, status } = run("sense-a2a", ["identity", "--agent-name", AGENT, "--json"])
    expect(status, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ did: DID, created: false })
  })

  it("runs his waits as they were, and never the house check", async () => {
    const daemon = spawn("ouro-v2", ["up", "--foreground", "--synthetic", "--bundle", bundle], { env: env(), stdio: ["ignore", "inherit", "inherit"] })
    try {
      await expect.poll(() => fs.existsSync(path.join(bundle, "state/daemon.json")), { timeout: 60_000 }).toBe(true)
      // One round of its scheduler (every 30 s, and at the start) takes his habit files in.
      await new Promise((done) => setTimeout(done, 40_000))
      expect(v2("status").status).toBe(0)
    } finally {
      const ended = new Promise((done) => daemon.once("exit", done))
      daemon.kill("SIGTERM")
      await ended
    }
    const store = openDatabase(path.join(bundle, "state/ouro.db"))
    const rows = (table: string) => Object.fromEntries((store.prepare(`SELECT id, body FROM ${table}`).all() as { id: string; body: string }[]).map(({ id, body }) => [id, JSON.parse(body)]))
    const habits = rows("habits")
    console.log(JSON.stringify(habits, null, 2).slice(0, 4000))
    expect(habits["sanctuary-health"].status).toBe("cancelled")
    expect(habits["house-care-sweep"]).toMatchObject({ status: "active", cadence: expect.stringMatching(/^\d+ \d+ \* \* \*$/u) })
    expect(habits["address-watch-watch"]).toMatchObject({ status: "active", cadence: "15m" })
    expect(rows("scheduled_tasks")).toHaveProperty("after-the-move")
    expect(Object.values(rows("habit_receipts")).map((receipt) => receipt.habit_id)).not.toContain("sanctuary-health")
    store.close()
  }, 180_000)

  it("goes back to one v1 accepts", async () => {
    expect((await backToV1({ home, agent: AGENT }, deps())).state).toBe("v1")
    expect(isV2Bundle(bundle)).toBe(false)
    expect(inspectSanctuaryPackageManagedBundle({ packageRoot: path.resolve(__dirname, "../../../deploy/unraid/sanctuary.ouro"), agentRoot: bundle, runtimePackageVersion: JSON.parse(fs.readFileSync(path.join(bundle, "bundle-meta.json"), "utf8")).runtimeVersion })).toMatchObject({ ok: true, data: { ready: true } })
    expect(JSON.parse(fs.readFileSync(path.join(bundle, "arc/obligations/ob-old.json"), "utf8")).status).toBe("pending")
  })
})

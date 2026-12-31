import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { modelAnswered, modelAnsweredFile } from "../../v2/health-check"
import { startButler, type StartDeps, type Started } from "../../v2/start"
import type { Command } from "../../v2/keep-running"
import { fakeRunner } from "./fake-runner"

const ARGV = ["node", "/opt/ouro/dist/v2/start.js", "--package-managed-agent", "butler"]
const ANSWERED = JSON.stringify({ data: { probe: { lanes: [{ lane: "inner", answered_ms: 3 }, { lane: "outward", answered_ms: 12 }] } } })
let home: string, bundle: string

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "start-")))
  vi.stubEnv("HOME", home)
  bundle = path.join(home, "AgentBundles", "butler.ouro")
  fs.mkdirSync(path.join(home, ".ouro-cli"))
  fs.mkdirSync(path.join(bundle, "state"), { recursive: true })
  settings({ enabled: true, listen: "192.0.2.7:18940", publicUrl: "http://192.0.2.7:18940" })
})
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })

const settings = (a2a?: object) => fs.writeFileSync(path.join(bundle, "agent.json"), JSON.stringify({ version: 2, enabled: true, ...(a2a ? { senses: { a2a } } : {}) }), { mode: 0o600 })
const bridgeIsUp = (port: number) => fs.writeFileSync(path.join(home, ".ouro-cli", "v2", "bridge.json"), JSON.stringify({ url: `http://127.0.0.1:${port}`, token: "made-up" }))

function parts(reports = [ANSWERED]) {
  const fake = fakeRunner()
  const asked: Command[] = []
  const pauses: number[] = []
  const engine = { answers: true }
  const deps: StartDeps = {
    ...fake.runner, home, argv: ARGV,
    // Real pauses, but short, so everything that waits lets the rest go on.
    sleep: (milliseconds) => { pauses.push(milliseconds); return new Promise((resolve) => setTimeout(resolve, Math.min(milliseconds / 1_000, 10))) },
    output: async (command) => { asked.push(command); return reports.length > 1 ? reports.shift()! : reports[0]! },
    ask: async () => ({ status: engine.answers ? 200 : 503, body: {} }),
  }
  /** The latest start of a program, once there is one. */
  const started = async (name: string, times = 1) => {
    await vi.waitFor(() => { expect(fake.started.filter(({ command }) => command.join(" ").includes(name)).length).toBeGreaterThanOrEqual(times) })
    return fake.started.filter(({ command }) => command.join(" ").includes(name)).at(-1)!
  }
  const start = async (): Promise<Started> => {
    const starting = startButler(deps)
    ;(await started("move-main.js")).end("exit code 0", 0)
    return starting
  }
  return { ...fake, runs: fake.started, deps, asked, pauses, engine, started, start }
}

describe("starting the Butler on the v2 engine", () => {
  it("moves his files, then starts the engine, and only then what talks to it", async () => {
    fs.writeFileSync(path.join(bundle, "state", "daemon.json"), "{}")
    const { runs, engine, started, start } = parts()
    engine.answers = false
    await start()
    const [move, daemon, bridge] = runs.map(({ command }) => command)
    expect(move).toEqual(["node", expect.stringMatching(/\/v2\/move-main\.js$/u), "to-v2"])
    expect(daemon).toEqual(["ouro-v2", "up", "--foreground", "--bundle", bundle, "--lane", "outward"])
    expect(bridge).toEqual(["node", expect.stringMatching(/\/v2\/telegram-bridge-main\.js$/u)])
    expect(fs.existsSync(path.join(bundle, "state", "daemon.json"))).toBe(false)
    expect(fs.existsSync(path.join(bundle, "mcp", "media-mcp.mjs"))).toBe(true)
    bridgeIsUp(4100)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(runs).toHaveLength(3)

    engine.answers = true
    expect((await started("sense-telegram")).command).toEqual([
      "sense-telegram", "--sense-socket", `${bundle}/state/sense.sock`, "--token-file", `${bundle}/state/sense-tokens/telegram.token`,
      "--bot-token-file", `${home}/.ouro-cli/v2/telegram.token`, "--offset-file", `${bundle}/state/senses/telegram/offset`, "--api-root", "http://127.0.0.1:4100",
    ])
    expect((await started("sense-a2a")).command).toEqual([
      "sense-a2a", "--sense-socket", `${bundle}/state/sense.sock`, "--token-file", `${bundle}/state/sense-tokens/a2a.token`,
      "--agent-name", "butler", "--listen", "192.0.2.7:18940", "--public-url", "http://192.0.2.7:18940", "--seen-dir", `${bundle}/state/senses/a2a/seen`,
    ])
    expect((await started("house-runner.js")).command).toEqual(["node", expect.stringMatching(/\/v2\/house-runner\.js$/u)])
  })

  it("keeps one machine id through every start", async () => {
    const file = path.join(home, ".ouro-cli", "v2", "machine-id")
    await parts().start()
    const first = fs.readFileSync(file, "utf8")
    expect(first).toMatch(/^[0-9a-f]{32}\n$/u)
    await parts().start()
    expect(fs.readFileSync(file, "utf8")).toBe(first)
  })

  it("starts Telegram again with each new bridge", async () => {
    const { started, start } = parts()
    await start()
    bridgeIsUp(4100)
    const first = await started("sense-telegram")
    ;(await started("telegram-bridge")).end("exit code 1", 1)
    await started("telegram-bridge", 2)
    expect(first.signals).toEqual(["SIGTERM"])
    bridgeIsUp(4200)
    expect((await started("sense-telegram", 2)).command.at(-1)).toBe("http://127.0.0.1:4200")
  })

  it.each([[undefined], [{ enabled: false, listen: "127.0.0.1:18940" }], [{ enabled: true }]])("starts no line to other agents with %j", async (a2a) => {
    settings(a2a)
    const { runs, started, start } = parts()
    await start()
    await started("house-runner.js")
    expect(runs.some(({ command }) => command[0] === "sense-a2a")).toBe(false)
  })

  it("gives other agents the address he listens on when no other is set", async () => {
    settings({ enabled: true, listen: "127.0.0.1:18940" })
    const { started, start } = parts()
    await start()
    expect((await started("sense-a2a")).command).toContain("http://127.0.0.1:18940")
  })

  it("notes that his model answered, once it has", async () => {
    const silent = JSON.stringify({ data: { lines: [{ ok: true, says: "his vault opens" }, { ok: false, says: "the model is away." }, { ok: false, says: "no backup" }], probe: { lanes: [{ lane: "inner", answered_ms: 5 }, { lane: "outward", answered_ms: null }] } } })
    const { deps, asked, said, pauses, start } = parts(["not a report", silent, silent, silent, silent, silent, ANSWERED])
    fs.mkdirSync(path.dirname(modelAnsweredFile(home)), { recursive: true })
    fs.writeFileSync(modelAnsweredFile(home), "an earlier release")
    const { stop } = await start()
    expect(modelAnswered(home)).toBe(false)
    await vi.waitFor(() => { expect(modelAnswered(home)).toBe(true) })
    expect(asked).toHaveLength(7)
    expect(asked[0]).toEqual(["ouro-v2", "doctor", "--probe", "--json", "--bundle", bundle])
    expect(said.filter((line) => line.startsWith("his model hasn't answered"))).toHaveLength(6)
    expect(said).toContain("his model hasn't answered a test question yet: the engine gave no report. Asking again in 5 s")
    expect(said).toContain("his model hasn't answered a test question yet: the model is away. Asking again in 10 s")
    expect(pauses.filter((pause) => pause >= 5_000)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000])
    stop()

    // Once is enough for a release.
    const again = parts([ANSWERED])
    const second = await again.start()
    expect(again.asked).toEqual([])
    second.stop()
  })

  it("stops the engine first, then the rest, and ends well", async () => {
    const { runs, said, started, start } = parts()
    const { ended, stop } = await start()
    bridgeIsUp(4100)
    for (const name of ["sense-telegram", "sense-a2a", "house-runner"]) await started(name)
    stop()
    stop()
    expect(await ended).toBe(0)
    expect(runs.slice(1).map(({ command, signals }) => [path.basename(command.find((word) => /\.js$|^sense-|^ouro-v2$/u.test(word))!), signals[0]])).toEqual(expect.arrayContaining([
      ["ouro-v2", "SIGTERM"], ["telegram-bridge-main.js", "SIGTERM"], ["sense-telegram", "SIGTERM"], ["sense-a2a", "SIGTERM"], ["house-runner.js", "SIGTERM"],
    ]))
    expect(said).toEqual([])
  })

  it.each([[7, 7], [0, 1], [null, 1]])("ends the container when the engine ends by itself with %j", async (code, expected) => {
    const { said, started, start } = parts()
    const { ended } = await start()
    ;(await started("ouro-v2")).end("it broke", code)
    expect(await ended).toBe(expected)
    expect(said).toContain("the engine ended (it broke), so his container ends and the server starts it again. What the engine said is above this in his log")
  })

  it("doesn't start him when his files can't be moved or installed, or aren't there", async () => {
    const failed = parts()
    const starting = startButler(failed.deps)
    ;(await failed.started("move-main.js")).end("exit code 1", 1)
    const { ended, stop } = await starting
    stop()
    expect(await ended).toBe(1)
    // The move has said why itself.
    expect(failed.said).toEqual([])
    const killed = parts()
    const cut = startButler(killed.deps)
    ;(await killed.started("move-main.js")).end("killed by SIGKILL", null)
    expect(await (await cut).ended).toBe(1)
    expect(killed.said).toEqual(["his files couldn't be moved to the new engine (killed by SIGKILL), so he isn't started"])

    const refused = async (says: string, argv = ARGV) => {
      const { deps, said, runs } = parts()
      expect(await (await startButler({ ...deps, argv })).ended).toBe(1)
      expect(said.join("\n")).toContain(says)
      expect(runs).toEqual([])
    }
    await refused("The Butler's installation needs attention", [...ARGV, ...ARGV.slice(2)])
    fs.rmSync(path.join(bundle, "mcp"), { recursive: true })
    fs.symlinkSync(os.tmpdir(), path.join(bundle, "mcp"))
    await refused("The Butler's installation needs attention")
    fs.mkdirSync(path.join(home, "AgentBundles", "sanctuary.ouro"))
    await refused("has two Butlers")
    fs.rmSync(path.join(home, "AgentBundles"), { recursive: true })
    await refused("Butler is not installed on this server yet")
  })
})

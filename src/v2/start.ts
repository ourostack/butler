import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { butlerOnDisk } from "../heart/butler-agent"
import { noteButlerStart } from "../heart/daemon/butler-restarts"
import { managedFilesThatDiffer } from "../heart/daemon/sanctuary-bundle-migration"
import { prepareSanctuaryPackageManagedBundle, resolveSanctuaryPackageManagementActivation } from "../heart/daemon/sanctuary-package-management"
import { notInstalledMessage } from "../products/butler-not-installed"
import { butlerPackageRoot, butlerPackageVersion } from "../products/butler-package"
import { askDaemon } from "./daemon-client"
import { MODEL_ANSWERED_FILE } from "./health-check"
import { keepRunning, runCommand, until, type Command, type Kept, type Runner } from "./keep-running"

export interface StartDeps extends Runner {
  home: string
  argv: string[]
  /** What a program prints, also when it fails. */
  output(command: Command): Promise<string>
  /** Asks the daemon of this bundle. */
  ask: typeof askDaemon
  modelAnsweredFile: string
}

export interface Started {
  /** The exit code of the container, once everything has ended. */
  ended: Promise<number>
  stop(): void
}

// Docker gives a container ten seconds to stop, and then kills what is left. The engine saves each step of a turn as it goes, so
// cutting it off after six loses nothing; the rest have nothing to save.
const ENGINE_STOPS_WITHIN_MS = 6_000
const REST_STOPS_WITHIN_MS = 2_000
const LONGEST_PROBE_PAUSE_MS = 60_000
/** One short question gets its answer or an error within seconds. After two minutes it hangs, and nothing would ask again. */
const PROBE_HANGS_MS = 120_000

const program = (name: string): string => path.join(__dirname, name)

/** v2 ties what it encrypts, and the copies of him it counts, to the machine's id. The image has none; /etc/machine-id there points here, where an update keeps it. */
export function keepMachineId(home: string): void {
  const file = path.join(home, ".ouro-cli", "v2", "machine-id")
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  if (!fs.existsSync(file)) fs.writeFileSync(file, `${randomBytes(16).toString("hex")}\n`, { mode: 0o600 })
}

/** Puts the files a release installs in his bundle, as v1's start did: his media tools among them. Throws when they can't be. */
function installReleaseFiles(agent: string, bundlesRoot: string, deps: StartDeps): void {
  const decision = resolveSanctuaryPackageManagementActivation({ mode: "production", argv: deps.argv, managedAgents: [agent], repoRoot: butlerPackageRoot(), bundlesRoot, runtimePackageVersion: butlerPackageVersion() })
  // Before the files are put back, so a start that fails after that is still told of.
  if (decision.kind === "active") noteButlerStart({ version: decision.runtimePackageVersion, differs: managedFilesThatDiffer(decision), at: deps.now() })
  prepareSanctuaryPackageManagedBundle(decision)
}

/** The arguments of `sense-a2a`, from the address the move wrote in his settings; null when he doesn't talk to other agents. */
function a2aCommand(agent: string, bundle: string): Command | null {
  const { senses } = JSON.parse(fs.readFileSync(path.join(bundle, "agent.json"), "utf8")) as { senses?: { a2a?: { enabled?: boolean; listen?: string; publicUrl?: string } } }
  const a2a = senses?.a2a
  if (a2a?.enabled !== true || !a2a.listen) return null
  return ["sense-a2a", ...senseArguments(bundle, "a2a"), "--agent-name", agent, "--listen", a2a.listen, "--public-url", a2a.publicUrl ?? `http://${a2a.listen}`, "--seen-dir", path.join(bundle, "state", "senses", "a2a", "seen")]
}
const senseArguments = (bundle: string, sense: string): string[] => ["--sense-socket", path.join(bundle, "state", "sense.sock"), "--token-file", path.join(bundle, "state", "sense-tokens", `${sense}.token`)]

/** Asks his model one line until it answers, once for each container, and notes that it did: the engine itself only finds out when somebody writes. */
async function proveModel(bundle: string, deps: StartDeps, stopped: () => boolean): Promise<void> {
  if (fs.existsSync(deps.modelAnsweredFile)) return
  for (let pause = 5_000; !stopped(); pause = Math.min(pause * 2, LONGEST_PROBE_PAUSE_MS)) {
    const report = await deps.output(["ouro-v2", "doctor", "--probe", "--json", "--bundle", bundle])
    let why = "the engine gave no report."
    try {
      const { probe, lines } = JSON.parse(report).data as { probe: { lanes: { lane: string; answered_ms: number | null }[] }; lines: { ok: boolean; says: string }[] }
      if (probe.lanes.some(({ lane, answered_ms }) => lane === "outward" && answered_ms !== null)) return fs.writeFileSync(deps.modelAnsweredFile, new Date(deps.now()).toISOString())
      why = lines.filter(({ ok, says }) => !ok && /model|credential|vault/iu.test(says)).map(({ says }) => says).join(" ")
    } catch { /* said below */ }
    deps.say(`his model hasn't answered a test question yet: ${why} Asking again in ${pause / 1_000} s`)
    await deps.sleep(pause)
  }
}

/** Starts the Butler on the v2 engine and keeps him running, until he is told to stop or the engine ends. */
export async function startButler(deps: StartDeps): Promise<Started> {
  const refuse = (code: number): Started => ({ ended: Promise.resolve(code), stop: () => {} })
  const bundlesRoot = path.join(deps.home, "AgentBundles")
  const notInstalled = notInstalledMessage(deps.argv, () => bundlesRoot)
  if (notInstalled) { deps.say(notInstalled); return refuse(1) }
  const agent = butlerOnDisk(bundlesRoot, fs.existsSync)
  if (!agent) { deps.say(`${bundlesRoot} has two Butlers, butler.ouro and sanctuary.ouro. Move one of them away, then start him again`); return refuse(1) }

  const bundle = path.join(bundlesRoot, `${agent}.ouro`)
  keepMachineId(deps.home)
  try { installReleaseFiles(agent, bundlesRoot, deps) } catch (error) { deps.say((error as Error).message); return refuse(1) }
  const moved = await deps.run(["node", program("move-main.js"), "to-v2"]).ended
  if (moved.code !== 0) {
    // One that failed has said why, and that has to stay the last error in his log. One that was killed couldn't.
    if (moved.code !== 1) deps.say(`his files couldn't be moved to the new engine (${moved.how}), so he isn't started`)
    return refuse(1)
  }

  // It names a process of an earlier container, and here another one may have that number.
  fs.rmSync(path.join(bundle, "state", "daemon.json"), { force: true })
  const engine = deps.run(["ouro-v2", "up", "--foreground", "--bundle", bundle, "--lane", "outward"])
  const engineAnswers = () => until(async () => (await deps.ask(bundle, "GET", "/v1/health", undefined, 5_000)).status === 200, deps)

  const kept = path.join(deps.home, ".ouro-cli", "v2")
  const bridgeFile = path.join(kept, "bridge.json")
  let telegram: Kept | null = null
  // Each start of the bridge has a new address and secret, so the sense that used the old ones starts again with it.
  const bridge = keepRunning("the Telegram bridge", async () => {
    fs.rmSync(bridgeFile, { force: true })
    telegram?.restart()
    return ["node", program("telegram-bridge-main.js")]
  }, deps)
  telegram = keepRunning("Telegram", async () => {
    await engineAnswers()
    const { url } = await until(() => JSON.parse(fs.readFileSync(bridgeFile, "utf8")) as { url: string }, deps)
    const offset = path.join(bundle, "state", "senses", "telegram", "offset")
    fs.mkdirSync(path.dirname(offset), { recursive: true, mode: 0o700 })
    return ["sense-telegram", ...senseArguments(bundle, "telegram"), "--bot-token-file", path.join(kept, "telegram.token"), "--offset-file", offset, "--api-root", url]
  }, deps)
  const a2a = keepRunning("his line to other agents", async () => { await engineAnswers(); return a2aCommand(agent, bundle) }, deps)
  const house = keepRunning("the house runner", async () => { await engineAnswers(); return ["node", program("house-runner.js")] }, deps)

  let stopping: Promise<void> | null = null
  void engineAnswers().then(() => proveModel(bundle, deps, () => stopping !== null))

  /** The engine first, while what it still says can reach people. */
  const stopAll = async (): Promise<void> => {
    void house.stop("SIGTERM")
    engine.stop("SIGTERM")
    await Promise.race([engine.ended, deps.sleep(ENGINE_STOPS_WITHIN_MS)])
    engine.stop("SIGKILL")
    const rest = [house, telegram!, a2a, bridge]
    await Promise.race([Promise.all(rest.map((each) => each.stop("SIGTERM"))), deps.sleep(REST_STOPS_WITHIN_MS)])
    await Promise.all(rest.map((each) => each.stop("SIGKILL")))
  }
  const stop = (): Promise<void> => (stopping ??= stopAll())
  const ended = engine.ended.then(async ({ code, how }) => {
    const asked = stopping !== null
    if (!asked) deps.say(`the engine ended (${how}), so his container ends and the server starts it again. What the engine said is above this in his log`)
    await stop()
    return asked ? 0 : code || 1
  })
  return { ended, stop: () => { void stop() } }
}

/* v8 ignore start -- the program itself; its parts are tested above, and scripts/smoke-image.sh runs it @preserve */
if (require.main === module) {
  // He has no keyring. v1 kept what opens his vault in this file too, so both read the same one.
  const env = { ...process.env, OURO_VAULT_UNLOCK_STORE: process.env.OURO_VAULT_UNLOCK_STORE || "plaintext-file" }
  Object.assign(process.env, env)
  void startButler({
    home: os.homedir(), argv: process.argv, ask: askDaemon, modelAnsweredFile: MODEL_ANSWERED_FILE,
    run: (command) => runCommand(command, env),
    // doctor exits with an error when it finds anything at all, so only what it prints counts.
    output: ([file, ...args]) => new Promise((resolve) => { execFile(file, args, { env, maxBuffer: 64 * 1024 * 1024, timeout: PROBE_HANGS_MS, killSignal: "SIGKILL" }, (_error, stdout) => resolve(stdout)) }),
    sleep: (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds) }),
    now: Date.now,
    // An install or update that fails says his last error, and finds it by this word (`#residentError` in sanctuary-authority-root-lifecycle.ts).
    say: (line) => { process.stderr.write(`Error: ${line}\n`) },
  }).then(async ({ ended, stop }) => {
    process.once("SIGTERM", stop)
    process.once("SIGINT", stop)
    process.exit(await ended)
  })
}
/* v8 ignore stop */

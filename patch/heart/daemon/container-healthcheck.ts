import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { execFileSync } from "node:child_process"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { getAgentBundlesRoot, getRepoRoot } from "@ouro.bot/cli/heart/identity"
import { butlerPackageRoot, butlerPackageVersion } from "../../products/butler-package"
import { hasManagedAgentProcess, hasManagedSupercronicProcess, hasManagedTelegramProcess } from "@ouro.bot/cli/heart/daemon/container-runtime"
import { noteHealthCheck } from "./butler-restarts"
import { inspectSanctuaryPackageManagedBundle } from "./sanctuary-bundle-migration"
import { resolveSanctuaryPackageManagementActivation } from "./sanctuary-package-management"
import { failureCodeLine } from "@ouro.bot/cli/heart/daemon/cli-commands/failure-code"
import { butlerOnDisk, isButlerAgent } from "../butler-agent"
import { telegramStarted } from "../../products/telegram-started"

/** How long his Telegram must have lasted since it first asked for messages, so one that dies on them isn't running. Those that kept crashing in #158 lasted under one second. */
const TELEGRAM_STEADY_MS = 10_000

function failed(reason: string, at: number): never {
  noteHealthCheck(reason, at)
  emitNervesEvent({ level: "error", component: "daemon", event: "daemon.container_healthcheck_error", message: "container healthcheck failed", meta: { reason } })
  process.exitCode = 1
  throw Object.assign(new Error(reason), { code: reason === "missing agent" ? "missing-agent" : "unhealthy" })
}

export function runContainerHealthcheck(options: { argv?: string[]; now?: () => number } = {}): void {
  const argv = options.argv ?? process.argv
  const now = options.now ?? Date.now
  const checkedAt = now()
  const fail: (reason: string) => never = (reason) => failed(reason, checkedAt)
  const index = argv.indexOf("--agent")
  const given = index >= 0 ? argv[index + 1] : undefined
  const agent = isButlerAgent(given) ? butlerOnDisk(getAgentBundlesRoot(), fs.existsSync) ?? undefined : given
  if (!agent) fail("missing agent")
  const packageManagement = resolveSanctuaryPackageManagementActivation({ mode: "production", argv, managedAgents: [agent], repoRoot: butlerPackageRoot(), bundlesRoot: getAgentBundlesRoot(), runtimePackageVersion: butlerPackageVersion() })
  if (packageManagement.kind !== "active") fail("invalid package-managed Sanctuary activation")
  let installState
  try {
    installState = inspectSanctuaryPackageManagedBundle(packageManagement)
  } catch {
    fail("package-managed Sanctuary inspection unavailable")
  }
  // A start only goes on with the release's own files, so a difference now is an edit made since. The next start puts them back;
  // failing over it would have the host restart him in the middle of his turn. An unfinished update still fails.
  const edited = installState.ok && installState.data.parity === "mismatch" && installState.data.journalState === "absent"
  if (!installState.ok || !(installState.data.ready || edited)) fail("package-managed Sanctuary bundle is not ready")
  const healthPath = path.join(os.homedir(), ".ouro-cli", "daemon-health.json")
  let stat: fs.Stats
  let health: Record<string, unknown>
  try {
    stat = fs.statSync(healthPath)
    health = JSON.parse(fs.readFileSync(healthPath, "utf8")) as Record<string, unknown>
  } catch { fail("health state unavailable") }
  if (checkedAt - stat.mtimeMs > 90_000 || stat.mtimeMs > checkedAt + 1_000) fail("health state stale")
  if (health.pid !== 1 || !fs.existsSync("/proc/1")) fail("daemon is not PID 1")
  if (health.status !== "healthy" && health.status !== "partial") fail("daemon status is not ready")
  const degraded = Array.isArray(health.degraded) ? health.degraded as Array<{ component?: unknown }> : []
  if (degraded.some((entry) => typeof entry.component === "string" && entry.component.startsWith("provider:"))) fail("provider failed its live check")
  const agents = health.agents as Record<string, { status?: unknown; pid?: unknown }> | undefined
  const managed = agents?.[agent]
  if (!managed || managed.status !== "running" || typeof managed.pid !== "number" || managed.pid <= 0) fail("managed agent is not running")
  let inventory = ""
  try { inventory = execFileSync("ps", ["-eo", "pid=,args="], { encoding: "utf8", timeout: 2_000 }) }
  catch { fail("managed process inventory is unavailable") }
  const processes = [...inventory.matchAll(/^\s*(\d+)\s+(.*)$/gmu)].map(([, pid, args]) => ({ pid, args }))
  const processArguments = processes.map(({ args }) => args).join("\n")
  if (!hasManagedAgentProcess(processArguments, agent, getRepoRoot())) fail("managed agent is not running exactly once")
  if (!hasManagedTelegramProcess(processArguments, agent, getRepoRoot())) fail("managed Telegram sense is not running exactly once")
  // A Telegram that keeps crashing is caught alive now and then, so being there isn't enough: this one has to have asked for messages.
  const telegram = processes.find(({ args }) => hasManagedTelegramProcess(args, agent, getRepoRoot()))!
  const started = telegramStarted()
  const steadyFor = started ? checkedAt - started.at : 0
  // A negative time means the clock was set back since, not that he only just started.
  if (telegram.pid !== started?.pid || (steadyFor >= 0 && steadyFor < TELEGRAM_STEADY_MS)) fail("managed Telegram sense has not finished starting")
  if (!hasManagedSupercronicProcess(processArguments, agent)) fail("managed Supercronic scheduler is not running exactly once")
  noteHealthCheck(null, checkedAt)
  emitNervesEvent({ component: "daemon", event: "daemon.container_healthcheck_end", message: "container healthcheck passed", meta: { agent } })
}

/** The codes this program's card names; only these end its stderr (see failure-code.ts). */
const CARD_CODES = ["missing-agent", "unhealthy"]

/** Run the healthcheck as the container's entrypoint: a failure ends stderr with its code, and exits 1. */
export function runContainerHealthcheckMain(isMain: boolean, runner: () => void, writeError: (text: string) => void = (text) => { process.stderr.write(text) }): void {
  if (!isMain) return
  try {
    runner()
  } catch (error) {
    writeError(`${error instanceof Error ? error.message : String(error)}\n${failureCodeLine(error, CARD_CODES)}`)
    process.exitCode = 1
  }
}

runContainerHealthcheckMain(require.main === module, runContainerHealthcheck)

import * as fs from "node:fs"
import * as path from "node:path"
import { failureCodeLine } from "@ouro.bot/cli/heart/daemon/cli-commands/failure-code"
import { getAgentBundlesRoot } from "@ouro.bot/cli/heart/identity"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { butlerOnDisk } from "../heart/butler-agent"
import { noteCheckBegan, noteHealthCheck } from "../heart/daemon/butler-restarts"
import { askDaemon } from "./daemon-client"

/** Shared memory starts empty with the container, so a note here is never one an earlier start left. */
export const MODEL_ANSWERED_FILE = "/dev/shm/butler-model-answered"
/** Docker kills a check after 5 seconds, and one that is killed can't say why. */
const DAEMON_ANSWERS_WITHIN_MS = 4_000

/** Why he can't answer his owner now, or null when he can: the engine runs, his model has answered, and Telegram is connected. */
export async function whyNotHealthy(bundle: string, modelAnsweredFile = MODEL_ANSWERED_FILE): Promise<string | null> {
  let status: any
  try {
    const answer = await askDaemon(bundle, "GET", "/v1/status", undefined, DAEMON_ANSWERS_WITHIN_MS)
    if (answer.status !== 200) return `the engine answers with an error (HTTP ${answer.status})`
    status = answer.body
  } catch { return "the engine doesn't answer" }
  if (status.ready !== true) return "the engine can't use his files as they are; `ouro-v2 doctor` says what is wrong"
  if (status.can_answer === false) return `his model can't answer (${status.cannot_answer?.reason})`
  // The engine only knows once somebody has written, so until then the start's own question to the model counts.
  if (status.can_answer !== true && !fs.existsSync(modelAnsweredFile)) return "his model hasn't answered since he started"
  const telegram = status.senses?.senses?.find((sense: { id?: unknown }) => sense.id === "telegram")
  if (telegram?.connected !== true) return "Telegram isn't connected"
  if (telegram.health?.status === "error") return `Telegram doesn't work: ${telegram.health.detail}`
  return null
}

/** The container's health check. Keeps each result, so a restart it leads to can be explained afterwards. Answers the exit code. */
export async function runHealthCheck(writeError: (text: string) => void, modelAnsweredFile?: string): Promise<number> {
  noteCheckBegan(Date.now())
  const agent = butlerOnDisk(getAgentBundlesRoot(), fs.existsSync)
  const reason = agent ? await whyNotHealthy(path.join(getAgentBundlesRoot(), `${agent}.ouro`), modelAnsweredFile) : "his files aren't there, or there are two of him"
  noteHealthCheck(reason, Date.now())
  if (!reason) return 0
  emitNervesEvent({ level: "error", component: "daemon", event: "daemon.butler_v2_healthcheck_error", message: "the Butler's health check failed", meta: { reason } })
  writeError(`${reason}\n${failureCodeLine(Object.assign(new Error(reason), { code: "unhealthy" }), ["unhealthy"])}`)
  return 1
}

/* v8 ignore next -- the program itself; its parts are tested above @preserve */
if (require.main === module) void runHealthCheck((text) => process.stderr.write(text)).then((code) => { process.exitCode = code })

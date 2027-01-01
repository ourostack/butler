import * as fs from "node:fs"
import * as path from "node:path"
import { failureCodeLine } from "@ouro.bot/cli/heart/daemon/cli-commands/failure-code"
import { getAgentBundlesRoot } from "@ouro.bot/cli/heart/identity"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { butlerOnDisk } from "../heart/butler-agent"
import { noteCheckBegan, noteHealthCheck } from "../heart/daemon/butler-restarts"
import { askDaemon } from "./daemon-client"

/**
 * Where the start notes that his model has answered. It is in the container's own files and not in his: each install makes a new container,
 * which has to show it again, and a restart or going back to the old container keeps what that one has shown.
 */
export const MODEL_ANSWERED_FILE = "/var/tmp/butler-model-answered"
/** Where a check notes that everything worked, in the container's own files too. */
const BEEN_WELL_FILE = "/var/tmp/butler-been-well"
/** Docker kills a check after 5 seconds, and one that is killed can't say why. */
const DAEMON_ANSWERS_WITHIN_MS = 4_000

/**
 * Why he isn't well, or null: the engine runs with Telegram's program beside it and, until he has `beenWell` in this container, his model has
 * answered and Telegram works. Either going away later is no reason, as when the internet is down: the server restarts a Butler that isn't
 * well, and that would cut off his work, again and again, without bringing them back.
 */
export async function whyNotHealthy(bundle: string, beenWell = false, modelAnsweredFile = MODEL_ANSWERED_FILE): Promise<string | null> {
  let status: any
  try {
    const answer = await askDaemon(bundle, "GET", "/v1/status", undefined, DAEMON_ANSWERS_WITHIN_MS)
    if (answer.status !== 200) return `the engine answers with an error (HTTP ${answer.status})`
    status = answer.body
  } catch { return "the engine doesn't answer" }
  if (status.ready !== true) return "the engine can't use his files as they are; `ouro-v2 doctor` says what is wrong"
  const telegram = status.senses?.senses?.find((sense: { id?: unknown }) => sense.id === "telegram")
  if (telegram?.connected !== true) return "Telegram isn't connected"
  if (beenWell) return null
  // The engine only knows once somebody has written, so the start asks his model a question itself.
  if (status.can_answer !== true && !fs.existsSync(modelAnsweredFile)) return status.can_answer === false ? `his model can't answer (${status.cannot_answer?.reason})` : "his model hasn't answered yet since he was installed"
  if (telegram.health?.status === "error") return `Telegram doesn't work: ${telegram.health.detail}`
  return null
}

/** The container's health check. Keeps each result, so a restart it leads to can be explained afterwards. Answers the exit code. */
export async function runHealthCheck(writeError: (text: string) => void, beenWellFile = BEEN_WELL_FILE): Promise<number> {
  noteCheckBegan(Date.now())
  const agent = butlerOnDisk(getAgentBundlesRoot(), fs.existsSync)
  const reason = agent ? await whyNotHealthy(path.join(getAgentBundlesRoot(), `${agent}.ouro`), fs.existsSync(beenWellFile)) : "his files aren't there, or there are two of him"
  noteHealthCheck(reason, Date.now())
  if (!reason) {
    fs.writeFileSync(beenWellFile, "")
    return 0
  }
  emitNervesEvent({ level: "error", component: "daemon", event: "daemon.butler_v2_healthcheck_error", message: "the Butler's health check failed", meta: { reason } })
  writeError(`${reason}\n${failureCodeLine(Object.assign(new Error(reason), { code: "unhealthy" }), ["unhealthy"])}`)
  return 1
}

/* v8 ignore next -- the program itself; its parts are tested above @preserve */
if (require.main === module) void runHealthCheck((text) => process.stderr.write(text)).then((code) => { process.exitCode = code })

import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { loadOrCreateMachineIdentity } from "@ouro.bot/cli/heart/machine-identity"
import { refreshMachineRuntimeCredentialConfig } from "@ouro.bot/cli/heart/runtime-credentials"
import { butlerOnDisk } from "../heart/butler-agent"
import { backToV1, moveStatus, toV2, type MoveDeps, type MoveRecord, type Ran } from "./move"
import type { MoveHome } from "./move-home"

const USAGE = "Usage: node move-main.js to-v2|back-to-v1|status\nMoves the Butler's files to the v2 engine and back. Stop him first."

/** v1 keeps the key for pushing his folder here (SYNC_SECRET_DIR in the harness's src/heart/sync.ts). */
const SYNC_KEY = "/run/ouro-sync"

/** Ten minutes: git and the import end within seconds, so one that takes this long hangs, and the host would wait for it with him stopped. */
const HANGS_MS = 600_000

export function runProgram(command: string, args: string[]): Ran {
  const { status, stdout, stderr, error } = spawnSync(command, args, { encoding: "utf8", timeout: HANGS_MS, maxBuffer: 64 * 1024 * 1024 })
  return error ? { status: null, stdout: "", stderr: error.message } : { status, stdout, stderr }
}

/** This machine's part of his vault, read as his own processes read it. */
export async function machineConfig(agent: string): Promise<Record<string, unknown>> {
  const read = await refreshMachineRuntimeCredentialConfig(agent, loadOrCreateMachineIdentity({ homeDir: os.homedir() }).machineId)
  if (read.ok) return read.config
  if (read.reason === "missing") return {}
  throw new Error(read.error)
}

const DEPS: MoveDeps = { now: () => new Date(), run: runProgram, machineConfig, syncKeyMounted: () => fs.existsSync(SYNC_KEY) }

/** Runs one of the three and prints what came of it as JSON. Answers the exit code. */
export async function runMove(argv: string[], write: (text: string) => void, writeError: (text: string) => void, deps: MoveDeps = DEPS): Promise<number> {
  const home = os.homedir()
  const agent = butlerOnDisk(path.join(home, "AgentBundles"), fs.existsSync)
  const [command, ...more] = argv
  const work = new Map<string | undefined, (where: MoveHome, deps: MoveDeps) => Promise<MoveRecord>>([["to-v2", toV2], ["back-to-v1", backToV1], ["status", async (where) => moveStatus(where)]]).get(command)
  if (!work || more.length > 0) { writeError(`${USAGE}\n`); return 2 }
  if (!agent) { writeError(`There is no Butler to move in ${home}/AgentBundles, or there are two.\n`); return 1 }
  try {
    write(`${JSON.stringify(await work({ home, agent }, deps), null, 2)}\n`)
    return 0
  } catch (error) {
    writeError(`Error: his files couldn't be moved: ${(error as Error).message}\nNothing is lost. Run the same command again to go on from here.\n`)
    return 1
  }
}

/* v8 ignore start -- the program itself; its parts are tested @preserve */
if (require.main === module) void runMove(process.argv.slice(2), (text) => process.stdout.write(text), (text) => process.stderr.write(text)).then((code) => { process.exitCode = code })
/* v8 ignore stop */

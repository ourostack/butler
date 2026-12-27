import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"

import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"

const FIRST_LOOK_MS = 60_000
const AGAIN_MS = 10 * 60_000
const SETTLED_MS = 60 * 60_000
/** As long as another look waits for this one's lock (LOCK_STALE_MS in media-mcp.mjs). */
const LONGEST_LOOK_MS = 10 * 60_000

interface MediaServer { command?: unknown; args?: unknown; env?: Record<string, string>; cwd?: string }

/**
 * One look at the owner's audio rule, by the program behind his media tools and with its settings, so both use the same
 * credentials, notes and lock. It is a process of its own, so an Unmanic that hangs holds up nothing else. Answers with what
 * updateAudioRule in media-mcp.mjs says, "unread", "no-credentials", "no-media-tools", or "failed".
 */
export async function lookAtAudioRule(agentRoot: string, settled: boolean): Promise<string> {
  let media: MediaServer | undefined
  try {
    media = (JSON.parse(fs.readFileSync(path.join(agentRoot, "agent.json"), "utf8")) as { mcpServers?: { media?: MediaServer } }).mcpServers?.media
  } catch { return "failed" }
  const { command, args, env, cwd } = media ?? {}
  if (typeof command !== "string" || !Array.isArray(args)) return "no-media-tools"
  return new Promise((done) => {
    const child = execFile(command, [...args.map(String), "--update-audio-rule", ...(settled ? ["--settled"] : [])],
      { cwd, env: { ...process.env, ...env }, timeout: LONGEST_LOOK_MS, killSignal: "SIGKILL" },
      (error, stdout, stderr) => { process.stderr.write(stderr); done(error ? "failed" : stdout.trim() || "failed") })
    child.stdin?.end()
  })
}

/**
 * Brings an audio rule that is on up to date from the moment he starts, whether or not anybody writes to him. His media tools
 * start with his first turn, which in a quiet home can be a day after an update, and until then the old rule handles new films
 * (#128). Looks soon after a start, every ten minutes until the rule is this release's version or off, and now and then after
 * that: when two releases run side by side for a moment, the one that stays has the last word.
 */
export function keepAudioRuleCurrent(agentRoot: string, look: typeof lookAtAudioRule = lookAtAudioRule): void {
  let settled = false
  let last = ""
  const lookIn = (delay: number): void => {
    setTimeout(async () => {
      // A program that can't even be started, as when the server is out of memory, throws. The next look still comes.
      const result = await look(agentRoot, settled).catch(() => "failed")
      if (result !== last) emitNervesEvent({ component: "daemon", event: "daemon.butler_audio_rule_looked", message: "looked whether the audio rule is up to date", meta: { result } })
      last = result
      if (["off", "current", "updated"].includes(result)) settled = true
      lookIn(["busy", "elsewhere", "failed", "unread"].includes(result) ? AGAIN_MS : SETTLED_MS)
    }, delay).unref()
  }
  lookIn(FIRST_LOOK_MS)
}

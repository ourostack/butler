import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { withCode } from "@ouro.bot/cli/repertoire/tool-error-code"
import type { McpCall } from "./mcp-stdio"

/** The engine stops waiting for a tool that has been silent for ten minutes (`call_timeout` in ouro-mcp), and the owner may take longer than that. */
const PROGRESS_EVERY_MS = 30_000

/** Where the bridge (telegram-bridge.ts) answers. It makes a new token at each start, so this is read for every call. */
function bridge(): { url: string; token: string } {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".ouro-cli", "v2", "bridge.json"), "utf8")) as { url: string; token: string }
  } catch {
    throw new Error(withCode("Nothing ran: your way to the server's root service isn't up (~/.ouro-cli/v2/bridge.json can't be read). It starts with your container. Try once more in a minute, then tell the owner.", "root-host-unavailable"))
  }
}

/** Not fetch: that gives up on an answer after five minutes, and this one waits for a person. */
function post(address: string, body: string, signal: AbortSignal): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(address, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }, signal }, (response) => {
      const parts: Buffer[] = []
      response.on("data", (part: Buffer) => parts.push(part)).on("error", reject)
        .on("end", () => resolve({ status: response.statusCode!, text: Buffer.concat(parts).toString("utf8") }))
    })
    request.on("error", reject).end(body)
  })
}

/** Asks the root service to run one command. It asks the owner itself, on its own card, and answers once the command is over or refused. */
export async function runHostCommand({ args, key, turn, signal, progress }: McpCall): Promise<string> {
  // Which job this is doesn't matter much: root takes no command without a message from the owner in the last five minutes and a tap on its own card.
  if (turn && !turn.ownersWork) throw new Error(withCode("Nothing ran: a command on the server needs the owner asking for it in their own Telegram chat, and this turn isn't that chat or a job handed off from it.", "root-host-denied"))
  const { url, token } = bridge()
  const { command, targetResource, timeoutMs, verification } = args as { command: object; targetResource: string; timeoutMs: number; verification?: { expectedStateDigest: string } }
  // As on v1, a command that is checked afterwards names the file to check as its target.
  const checked = verification && { path: targetResource, expectedStateDigest: verification.expectedStateDigest }
  const ticking = setInterval(() => progress("waiting for the owner's yes, or for the command to end"), PROGRESS_EVERY_MS)
  try {
    const { status, text } = await post(`${url}/${token}/host-command`, JSON.stringify({ command, reason: targetResource, timeoutMs, verification: checked, key: key ?? randomUUID() }), signal)
    if (status !== 200) throw new Error(text)
    return text
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    if (code === "ECONNREFUSED") throw new Error(withCode("Nothing ran: your way to the server's root service isn't answering. Try once more in a minute, then tell the owner.", "root-host-unavailable"))
    if (code !== undefined) throw new Error(`The connection to the server's root service ended (${code}) before it answered, so whether the command ran isn't known. Check what it should have changed before you ask for it again.`)
    throw new Error(`The root service didn't run it to the end: ${message}`)
  } finally {
    clearInterval(ticking)
  }
}

import * as fs from "node:fs"
import * as http from "node:http"
import * as path from "node:path"

export interface DaemonAnswer { status: number; body: any }

/**
 * Asks the v2 daemon that runs this bundle, at the address and with the key it leaves in `state/daemon.json`. Without
 * `timeoutMs` it waits as long as the answer takes: a turn may work for hours, and it answers when the turn ends.
 */
export function askDaemon(bundle: string, method: string, route: string, body?: unknown, timeoutMs?: number): Promise<DaemonAnswer> {
  return new Promise((resolve, reject) => {
    const { addr, token } = JSON.parse(fs.readFileSync(path.join(bundle, "state", "daemon.json"), "utf8")) as { addr: string; token: string }
    const text = body === undefined ? "" : JSON.stringify(body)
    const request = http.request(`http://${addr}${route}`, {
      method, agent: false, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) },
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk)).on("error", reject).on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }) } catch (error) { reject(error as Error) }
      })
    })
    request.on("error", reject).end(text)
  })
}

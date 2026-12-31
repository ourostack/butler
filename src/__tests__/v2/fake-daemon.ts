import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as path from "node:path"

export interface Asked { method: string; url: string; authorization: string | undefined; body: any }

/** A stand-in for the v2 daemon's control API: it leaves its address in the bundle, and answers with what `answer` says. */
export async function fakeDaemon(bundle: string, answer: (asked: Asked) => { status?: number; text: string }): Promise<{ asked: Asked[]; close(): Promise<void> }> {
  const asked: Asked[] = []
  const server = http.createServer(async (request, response) => {
    let text = ""
    for await (const chunk of request) text += chunk
    const one = { method: request.method!, url: request.url!, authorization: request.headers.authorization, body: text ? JSON.parse(text) : undefined }
    asked.push(one)
    const { status = 200, text: reply } = answer(one)
    if (reply === "hangs up") response.socket!.destroy()
    else if (reply !== "stays silent") response.writeHead(status).end(reply)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  fs.mkdirSync(path.join(bundle, "state"), { recursive: true })
  fs.writeFileSync(path.join(bundle, "state", "daemon.json"), JSON.stringify({ pid: 1, addr: `127.0.0.1:${(server.address() as AddressInfo).port}`, token: "made-up-key" }))
  return { asked, close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections() }) }
}

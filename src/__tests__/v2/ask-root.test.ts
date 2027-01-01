import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runHostCommand } from "../../v2/ask-root"
import type { McpCall } from "../../v2/mcp-stdio"

const file = () => path.join(os.homedir(), ".ouro-cli", "v2", "bridge.json")
const command = { kind: "executable", executable: "/usr/bin/uptime", arguments: [] }
const call = (over: Partial<McpCall> = {}): McpCall => ({
  name: "sanctuary_host_execute", args: { targetHost: "house", targetResource: "how long it has been up", command, timeoutMs: 5000 },
  key: "k1", turn: { session: "telegram:42", owner: true, ownersWork: true }, signal: new AbortController().signal, progress: vi.fn(), ...over,
})

describe("a command on the server", () => {
  let server: http.Server
  let asked: { url: string; body: Record<string, unknown> }[]
  let respond: (response: http.ServerResponse) => void

  beforeEach(async () => {
    asked = []
    respond = (response) => { response.writeHead(200).end('{"state":"completed"}') }
    server = http.createServer((request, response) => {
      let body = ""
      request.on("data", (part) => { body += String(part) }).on("end", () => { asked.push({ url: request.url!, body: JSON.parse(body) as Record<string, unknown> }); respond(response) })
    })
    await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done) })
    fs.mkdirSync(path.dirname(file()), { recursive: true })
    fs.writeFileSync(file(), JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, token: "made-up-token" }))
  })
  afterEach(() => { vi.useRealTimers(); server.closeAllConnections(); server.close(); fs.rmSync(file(), { force: true }) })

  it("goes to the bridge with its reason and key, and its receipt comes back as it is", async () => {
    await expect(runHostCommand(call())).resolves.toBe('{"state":"completed"}')
    expect(asked).toEqual([{ url: "/made-up-token/host-command", body: { command, reason: "how long it has been up", timeoutMs: 5000, key: "k1" } }])
    const verification = { profile: "file.digest.v1", expectedStateDigest: `sha256:${"a".repeat(64)}` }
    await runHostCommand(call({ key: null, turn: null, args: { command, targetResource: "/etc/motd", timeoutMs: 1, verification } }))
    expect(asked[1]!.body).toMatchObject({ verification: { path: "/etc/motd", expectedStateDigest: verification.expectedStateDigest }, key: expect.stringMatching(/^[0-9a-f-]{36}$/u) as string })
  })

  it("is asked from a job the owner's chat handed off, and refused in a turn that is neither", async () => {
    await expect(runHostCommand(call({ turn: { session: "scheduled:handoff-1", owner: false, ownersWork: true } }))).resolves.toBe('{"state":"completed"}')
    asked = []
    await expect(runHostCommand(call({ turn: { session: "a2a:peer", owner: false, ownersWork: false } }))).rejects.toThrow(/Nothing ran.*\(code: root-host-denied\)/u)
    expect(asked).toEqual([])
  })

  it("keeps telling the engine that it waits, until the owner has answered", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    let release = (): void => {}
    respond = (response) => { release = () => { response.end("{}") } }
    const waiting = call()
    const done = runHostCommand(waiting)
    await expect.poll(() => asked.length).toBe(1)
    vi.advanceTimersByTime(65_000)
    expect(waiting.progress).toHaveBeenCalledTimes(2)
    release()
    await done
    expect(vi.getTimerCount()).toBe(0)
  })

  it("says whether anything can have run when it goes wrong, and never shows the token", async () => {
    respond = (response) => { response.writeHead(500).end("the bridge failed on this request") }
    await expect(runHostCommand(call())).rejects.toThrow("The root service didn't run it to the end: the bridge failed on this request")
    respond = (response) => { response.destroy() }
    await expect(runHostCommand(call())).rejects.toThrow(/\(ECONNRESET\) before it answered, so whether the command ran isn't known/u)
    server.closeAllConnections()
    await new Promise((done) => { server.close(done) })
    const refused = await runHostCommand(call()).catch((error: Error) => error.message)
    expect(refused).toContain("isn't answering")
    expect(refused).not.toContain("made-up-token")
    fs.rmSync(file())
    await expect(runHostCommand(call())).rejects.toThrow(/Nothing ran.*bridge\.json/u)
  })
})

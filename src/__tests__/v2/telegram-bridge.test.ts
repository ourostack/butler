import { generateKeyPairSync } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { TELEGRAM_TEST_ID_FLOOR, TelegramApiError, type TelegramUpdate } from "@harness/senses/telegram-client"
import { authorityArtifactDigest, signAuthorityPayload } from "../../heart/daemon/sanctuary-authority-codec"
import { FileSanctuaryHostAuthority } from "../../heart/daemon/sanctuary-host-authority"
import { FileSanctuaryTelegramAuthorityGateway, sanctuaryAuthorityPublicKeyDigest } from "../../heart/daemon/sanctuary-telegram-authority-gateway"
import { createSanctuaryTelegramAuthorityServer, SanctuaryTelegramAuthorityService, SocketSanctuaryTelegramAuthorityClient } from "../../heart/daemon/sanctuary-telegram-authority-service"
import { createSanctuaryTelegramAuthorityTransport } from "../../products/telegram-authority-transport"
import { createUpdateFeed, failureAnswer, readParams, rootRequest } from "../../v2/telegram-bridge"
import { runTelegramBridge } from "../../v2/telegram-bridge-main"

const cleanUp: Array<() => unknown> = []
afterEach(async () => { for (const step of cleanUp.splice(0).reverse()) await step() })

const words = (id: number, text = `message ${id}`, from = 42): TelegramUpdate => ({
  update_id: id, message: { message_id: id + 100, from: { id: from }, chat: { id: from, type: "private" }, text },
})

/** The real root service on its real socket, in front of a made-up Telegram that keeps to Telegram's own rules. */
async function house() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "b-"))
  cleanUp.push(() => fs.rmSync(root, { recursive: true, force: true }))
  const keys = generateKeyPairSync("ed25519")
  const publicKeyDigest = sanctuaryAuthorityPublicKeyDigest(keys.privateKey)
  const identity = { targetHost: "sanctuary", botId: "123456", ownerUserId: "42", ownerChatId: "42", keyId: "issuer-1", publicKeyDigest, ...keys }
  const gateway = new FileSanctuaryTelegramAuthorityGateway(path.join(root, "agent"), identity)
  gateway.initializeCursor(0)
  const hostAuthority = new FileSanctuaryHostAuthority(path.join(root, "agent"), { ...identity, resolveOwnerObservation: (input) => gateway.ownerObservation(input) })
  const sent: Array<{ method: string; body: any }> = []
  const updates: TelegramUpdate[] = []
  const refusals: Error[] = []
  const telegram = { quietMs: 150 }
  let arrived = (): void => undefined
  const api = {
    async request(method: string, body: any) {
      if (method === "getUpdates") {
        const waiting = () => updates.filter((update) => update.update_id >= body.offset)
        if (waiting().length === 0) await new Promise<void>((resolve) => { arrived = resolve; setTimeout(resolve, telegram.quietMs) })
        return waiting()
      }
      sent.push({ method, body })
      const refusal = method === "getMe" ? undefined : refusals.shift()
      if (refusal) throw refusal
      if (method === "getMe") return { id: 123456 }
      if (method === "getFile") return { file_path: "voice/made-up.oga" }
      return method.startsWith("send") ? { message_id: 500 + sent.length } : true
    },
    stop: vi.fn(),
  }
  const execute = vi.fn(async (permit: any) => signAuthorityPayload({ domain: "ouro.sanctuary.host-receipt.v1", keyId: "issuer-1", privateKey: keys.privateKey, payload: {
    targetHost: "sanctuary", permitId: permit.payload.permitId, permitDigest: authorityArtifactDigest(permit.domain, permit.payload),
    registrationId: permit.payload.registrationId, state: "verified", startedAt: new Date().toISOString(), completedAt: new Date().toISOString(),
    exitCode: 0, signal: null, timedOut: false, cancelled: false, outputOverflow: false,
    stdoutDigest: `sha256:${"a".repeat(64)}`, stderrDigest: `sha256:${"b".repeat(64)}`, stdoutBytes: 2, stderrBytes: 0, stdoutExcerpt: "0\n", stderrExcerpt: "",
    cleanup: "cgroup_empty", containment: "approved_root_may_escape", verificationBefore: null, verificationAfter: null, errorCategory: null, publicKeyDigest,
  } }))
  const service = new SanctuaryTelegramAuthorityService({
    api: api as never, gateway, hostAuthority, hostExecutor: { execute },
    downloadFile: async (filePath) => filePath.endsWith("oga") ? { body: Buffer.from("made-up sound"), ...(updates.length > 1 ? { contentType: "audio/ogg" } : {}) } : Promise.reject(new Error("gone")),
  })
  const socketPath = path.join(root, "a.sock")
  const server = createSanctuaryTelegramAuthorityServer({ socketPath, dispatch: (method, params, inLine) => service.dispatch(method, params, inLine) })
  await server.listen()
  cleanUp.push(() => server.close())
  /** Methods whose next answer gets lost after root has done the work. */
  const lost = new Set<string>()
  const client = () => {
    const socket = new SocketSanctuaryTelegramAuthorityClient(socketPath)
    return { close: () => socket.close(), async request(method: string, params: Record<string, unknown>) {
      const result = await socket.request(method, params)
      if (lost.delete(method)) throw new Error("frontend socket closed")
      return result
    } }
  }
  const connect = () => createSanctuaryTelegramAuthorityTransport(client(), {
    expectedTargetHost: "sanctuary", expectedBotId: "123456", expectedOwnerUserId: "42", expectedOwnerChatId: "42", expectedKeyId: "issuer-1", expectedPublicKeyDigest: publicKeyDigest, publicKey: keys.publicKey,
  }, { ownerMessageOutlivesSettlement: true })
  const home = path.join(root, "home")
  const files = path.join(home, ".ouro-cli", "v2")

  async function bridge() {
    const running = await runTelegramBridge({ home, open: () => ({ credentials: { authorizedChatId: "42" }, authorityTransport: connect() }) as never })
    let stopped = false
    const stop = async () => { if (!stopped) { stopped = true; await running.stop() } }
    cleanUp.push(stop)
    const { url, token } = JSON.parse(fs.readFileSync(path.join(files, "bridge.json"), "utf8"))
    const call = async (method: string, body?: unknown, contentType = "application/json") => {
      const response = await fetch(`${url}/bot${token}/${method}`, { method: "POST", ...(body === undefined ? {} : body instanceof FormData ? { body } : { headers: { "content-type": contentType }, body: JSON.stringify(body) }) })
      return { status: response.status, ...await response.json() as { ok: boolean; result?: any; description?: string } }
    }
    const hostCommand = async (body: unknown, signal?: AbortSignal) => (await fetch(`${url}/${token}/host-command`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body), signal })).json() as Promise<any>
    return { url, token, call, hostCommand, stop }
  }
  /** The sense's own rule: remember the highest number and ask for the next (run_poll_loop in sense-telegram). */
  function sense() {
    const state = { offset: 0, got: [] as string[] }
    return { ...state, state, async poll(from: Awaited<ReturnType<typeof bridge>>, timeout = 0.1) {
      const { result } = await from.call("getUpdates", { offset: state.offset, timeout, allowed_updates: ["message"] })
      for (const update of result) {
        state.got.push(update.message?.text ?? update.callback_query?.data)
        state.offset = Math.max(state.offset, update.update_id + 1)
      }
      return result as TelegramUpdate[]
    } }
  }
  return { lost, telegram, gateway, api, sent, refusals, execute, server, connect, files, bridge, sense, push: (...more: TelegramUpdate[]) => { updates.push(...more); arrived() } }
}

describe("the bridge between the v2 Telegram sense and the root service", () => {
  it("keeps its address and a new secret in private files, and shows nothing to anyone without the secret", async () => {
    const f = await house()
    const first = await f.bridge()
    expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u)
    expect(JSON.parse(fs.readFileSync(path.join(f.files, "bridge.json"), "utf8"))).toEqual({ url: first.url, token: first.token, pid: process.pid })
    expect(fs.readFileSync(path.join(f.files, "telegram.token"), "utf8").trim()).toBe(first.token)
    expect(fs.statSync(f.files).mode & 0o777).toBe(0o700)
    for (const name of ["bridge.json", "telegram.token"]) expect(fs.statSync(path.join(f.files, name)).mode & 0o777).toBe(0o600)

    const wrong = "x".repeat(43)
    for (const [method, target] of [
      ["POST", "/"], ["POST", `/bot${wrong}/getMe`], ["POST", `/${wrong}/host-command`], ["GET", `/file/bot${wrong}/voice/made-up.oga`],
      ["GET", `/bot${first.token}/getMe`], ["GET", `/${first.token}/host-command`], ["POST", `/${first.token}/other`], ["POST", `/bot${first.token}`],
    ] as const) expect((await fetch(`${first.url}${target}`, { method })).status, target).toBe(404)
    expect(f.sent).toEqual([])

    await expect(first.call("getMe")).resolves.toEqual({ status: 200, ok: true, result: { id: 123456 } })
    await first.stop()
    expect((await f.bridge()).token).not.toBe(first.token)
  })

  it("gives an update until the sense asks for a higher number, and across a restart neither loses nor repeats one", async () => {
    const f = await house()
    const sense = f.sense()
    f.telegram.quietMs = 40_000
    const first = await f.bridge()
    const started = Date.now()
    await expect(sense.poll(first, 0.02)).resolves.toEqual([])
    expect(Date.now() - started, "the bridge waited for Telegram's own poll to end").toBeLessThan(20_000)
    f.telegram.quietMs = 150
    f.push(words(7), words(8))
    await vi.waitFor(async () => expect((await first.call("getUpdates")).result).toEqual([words(7)]))
    await expect(first.call("getUpdates", { offset: 7, timeout: 60 })).resolves.toMatchObject({ result: [words(7)] })
    expect(f.gateway.cursor()).toBe(0)
    await first.stop()

    // Not received yet, so it comes again.
    const second = await f.bridge()
    await expect(sense.poll(second, 60)).resolves.toEqual([words(7)])
    await second.stop()
    expect(f.gateway.cursor()).toBe(0)

    // The sense had it before the restart, so only the next one comes.
    const third = await f.bridge()
    await expect(sense.poll(third, 60)).resolves.toEqual([words(8)])
    expect(f.gateway.cursor()).toBe(8)
    await expect(sense.poll(third)).resolves.toEqual([])
    expect(f.gateway.cursor()).toBe(9)
    expect(sense.state.got).toEqual(["message 7", "message 8"])
    for (const bad of [{ offset: -1 }, { offset: "x" }, { timeout: -1 }, { timeout: "x" }]) await expect(third.call("getUpdates", bad)).resolves.toMatchObject({ status: 400, ok: false })
  })

  it("brings root's own test messages without making the sense skip real ones", async () => {
    const f = await house()
    const sense = f.sense()
    let bridge = await f.bridge()
    f.push(words(7))
    await sense.poll(bridge, 60)
    f.gateway.injectTestUpdate(words(TELEGRAM_TEST_ID_FLOOR, "first test"))
    f.gateway.injectTestUpdate(words(TELEGRAM_TEST_ID_FLOOR + 1, "second test"))
    await expect(sense.poll(bridge, 60)).resolves.toMatchObject([{ update_id: 8, message: { text: "first test" } }])
    await bridge.stop()
    bridge = await f.bridge()
    await sense.poll(bridge, 60)
    // Telegram's own next numbers are already behind what the sense asks for.
    f.push(words(8))
    await sense.poll(bridge, 60)
    f.push(words(9), words(30))
    for (let index = 0; index < 2; index += 1) await sense.poll(bridge, 60)
    await expect(sense.poll(bridge)).resolves.toEqual([])
    expect(sense.state).toEqual({ offset: 31, got: ["message 7", "first test", "second test", "message 8", "message 9", "message 30"] })
    expect(f.gateway.cursor()).toBe(31)
  })

  it("doesn't give a test message twice when a real one comes in between it and its receipt", async () => {
    const f = await house()
    const sense = f.sense()
    const first = await f.bridge()
    f.gateway.injectTestUpdate(words(TELEGRAM_TEST_ID_FLOOR, "a test"))
    await sense.poll(first, 60)
    await first.stop()
    // Root hands over the lowest number first, so the real one goes ahead of the test the sense already has.
    f.push(words(0, "a real one"))
    const second = await f.bridge()
    await sense.poll(second, 60)
    await vi.waitFor(async () => {
      await expect(sense.poll(second)).resolves.toEqual([])
      expect(f.gateway.poll()).toBeNull()
    })
    expect(sense.state.got).toEqual(["a test", "a real one"])
  })

  it("asks root again when a receipt's answer is lost or root is away", async () => {
    const f = await house()
    const transport = f.connect()
    cleanUp.push(() => transport.api.stop())
    fs.mkdirSync(f.files, { recursive: true })
    const paused: number[] = []
    const feed = createUpdateFeed({ transport, filePath: path.join(f.files, "updates.json"), onHostTap: vi.fn(), sleep: async (milliseconds) => {
      paused.push(milliseconds)
      await new Promise((resolve) => setTimeout(resolve, milliseconds === 1_000 ? 1 : milliseconds))
    } })
    f.push(words(7), words(8))
    const settle = transport.settleTransport.bind(transport)
    vi.spyOn(transport, "settleTransport").mockImplementationOnce(async (...input) => { await settle(...input); throw new Error("answer lost") })
    await expect(feed.get(0, 60_000)).resolves.toEqual([words(7)])
    vi.spyOn(transport.api, "request").mockRejectedValueOnce(new Error("root is away"))
    await expect(feed.get(8, 60_000)).resolves.toEqual([words(8)])
    expect(paused.filter((milliseconds) => milliseconds === 1_000)).toHaveLength(2)
    // Root away for as long as the sense waits is an error, not "nothing new".
    vi.spyOn(transport.api, "request").mockRejectedValue(new Error("root is away"))
    await expect(feed.get(9, 50)).rejects.toThrow("root is away")
  })

  it("sends while the sense waits for an update", async () => {
    const f = await house()
    const bridge = await f.bridge()
    let done = false
    const waiting = bridge.call("getUpdates", { offset: 0, timeout: 60 }).then(() => { done = true })
    await expect(bridge.call("sendMessage", { chat_id: 42, text: "on it", reply_parameters: { message_id: 3 } })).resolves.toMatchObject({ status: 200, ok: true, result: { message_id: 501 } })
    expect(done).toBe(false)
    expect(f.sent.at(-1)).toEqual({ method: "sendMessage", body: { chat_id: 42, text: "on it", reply_parameters: { message_id: 3 } } })
    f.push(words(7))
    await waiting
  })

  it("gives a text sent again after a long wait the first one's answer, and sends a new one like it again", async () => {
    const f = await house()
    const bridge = await f.bridge()
    const text = { chat_id: 42, text: "on it" }
    let release!: () => void
    const request = f.api.request
    vi.spyOn(f.api, "request").mockImplementationOnce(async (method, body) => { await new Promise<void>((resolve) => { release = resolve }); return request(method, body) })
    const gone = new AbortController()
    const first = fetch(`${bridge.url}/bot${bridge.token}/sendMessage`, { method: "POST", body: JSON.stringify(text), signal: gone.signal }).catch((error) => error.name)
    await vi.waitFor(() => expect(release).toBeDefined())
    gone.abort()
    await expect(first).resolves.toBe("AbortError")
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    await vi.waitFor(() => expect(f.sent).toHaveLength(1))
    await expect(bridge.call("sendMessage", text)).resolves.toMatchObject({ result: { message_id: 501 } })
    expect(f.sent).toHaveLength(1)
    await expect(bridge.call("sendMessage", text)).resolves.toMatchObject({ result: { message_id: 502 } })
  })

  it("hands on files both ways", async () => {
    const f = await house()
    const bridge = await f.bridge()
    const form = new FormData()
    form.append("chat_id", "42")
    form.append("reply_parameters", JSON.stringify({ message_id: 3 }))
    form.append("photo", new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }), "chart.png")
    await expect(bridge.call("sendPhoto", form)).resolves.toMatchObject({ ok: true })
    expect(f.sent.at(-1)).toEqual({ method: "sendPhoto", body: { chat_id: "42", reply_parameters: { message_id: 3 }, photo: { kind: "telegram_input_file", name: "chart.png", contentType: "image/png", bytes: Buffer.from([1, 2, 3]) } } })
    await expect(bridge.call("sendDocument", { document: "x".repeat(10_100_000) })).resolves.toMatchObject({ status: 413, description: expect.stringContaining("10 MB") })

    const voice = words(7)
    voice.message!.voice = { file_id: "made-up-voice" }
    f.push(voice)
    await bridge.call("getUpdates", { offset: 0, timeout: 60 })
    const { result } = await bridge.call("getFile", { file_id: "made-up-voice" })
    const download = () => fetch(`${bridge.url}/file/bot${bridge.token}/${result.file_path}`)
    const plain = await download()
    expect([plain.headers.get("content-type"), await plain.text()]).toEqual(["application/octet-stream", "made-up sound"])
    f.push(words(8))
    expect((await download()).headers.get("content-type")).toBe("audio/ogg")
    const absent = await fetch(`${bridge.url}/file/bot${bridge.token}/voice/never-seen.oga`)
    expect([absent.status, await absent.json()]).toEqual([400, { ok: false, error_code: 400, description: expect.stringContaining("refused this") }])
  })

  it("answers as Telegram does when something is refused, asks for patience or gets no answer", async () => {
    const f = await house()
    const bridge = await f.bridge()
    const send = () => bridge.call("sendMessage", { chat_id: 42, text: "hello" })
    f.refusals.push(
      new TelegramApiError("Bad Request: message to be replied not found", { status: 400 }),
      new TelegramApiError("Too Many Requests: retry after 9", { status: 429 }),
      new TelegramApiError("The operation was aborted due to timeout"),
    )
    await expect(send()).resolves.toMatchObject({ status: 400, error_code: 400, description: "Bad Request: message to be replied not found" })
    await expect(send()).resolves.toMatchObject({ status: 429 })
    await expect(send()).resolves.toMatchObject({ status: 504, description: expect.stringContaining("may have arrived") })
    const before = f.sent.length
    for (const [method, body] of [
      ["deleteMessage", { chat_id: 42, message_id: 1 }], ["pinChatMessage", { chat_id: 42, message_id: 1 }],
      ["sendMessage", { chat_id: 42, text: "hello", message_thread_id: 5 }], ["sendMessage", { chat_id: 42, text: "hello", protect_content: true }],
      ["editMessageText", { chat_id: 77, message_id: 1, text: "changed" }], ["sendMessage", { chat_id: 77, text: "a stranger" }], ["sendMessage", []],
    ] as const) await expect(bridge.call(method, body), method).resolves.toMatchObject({ status: 400, ok: false, description: expect.stringMatching(/^Bad Request: /u) })
    expect(f.sent).toHaveLength(before)
    await expect(bridge.call("editMessageText", { chat_id: 42, message_id: 1, text: "changed" })).resolves.toMatchObject({ ok: true })
    await f.server.close()
    cleanUp.splice(1, 1)
    // Until the bridge has noticed that root is gone, a message may have arrived.
    await vi.waitFor(async () => { await expect(send()).resolves.toMatchObject({ status: 429, parameters: { retry_after: 2 } }) })
    await vi.waitFor(async () => { await expect(bridge.call("getUpdates", { offset: 0, timeout: 0.1 })).resolves.toMatchObject({ status: 400, description: expect.stringContaining("isn't running") }) })
  })

  it("says what each kind of failure means, and shapes bodies to what root takes", async () => {
    expect(failureAnswer({ code: "ECONNREFUSED" }).status).toBe(429)
    expect(failureAnswer({ code: "request_failed" }).status).toBe(400)
    // A lost connection, or an answer that couldn't be read.
    expect(failureAnswer(new Error("invalid frontend socket response"))).toMatchObject({ status: 504, body: { description: expect.stringContaining("may have arrived") } })
    expect(rootRequest("answerCallbackQuery", { callback_query_id: "a", show_alert: false }, "42")).toEqual({ body: { callback_query_id: "a" } })
    expect(rootRequest("answerCallbackQuery", { callback_query_id: "a", show_alert: true }, "42")).toEqual({ body: { callback_query_id: "a", show_alert: true } })
    const nameless = "--b\r\nContent-Disposition: form-data; name=\"document\"; filename=\"\"\r\n\r\nhi\r\n--b--\r\n"
    const { document } = await readParams("multipart/form-data; boundary=b", Buffer.from(nameless)) as any
    expect(document).toMatchObject({ name: "file", contentType: "text/plain", bytes: Buffer.from("hi") })
  })

  it("answers with an error of its own when it fails, and stays up", async () => {
    const f = await house()
    const bridge = await f.bridge()
    f.push(words(7))
    fs.mkdirSync(path.join(f.files, "updates.json"))
    await expect(bridge.call("getUpdates", { offset: 0, timeout: 60 })).resolves.toMatchObject({ status: 400, ok: false })
    fs.rmdirSync(path.join(f.files, "updates.json"))
    await expect(bridge.call("getUpdates", { offset: 0, timeout: 60 })).resolves.toMatchObject({ result: [words(7)] })
    fs.mkdirSync(path.join(f.files, "host-commands.json"))
    await expect(bridge.hostCommand({ command: "id" })).resolves.toMatchObject({ ok: false, error_code: 500 })
  })

  it("runs a command once after the owner's tap, though the message was settled and the caller went away", async () => {
    const f = await house()
    const bridge = await f.bridge()
    const sense = f.sense()
    f.push(words(7, "clear the made-up cache"))
    await sense.poll(bridge, 60)
    await sense.poll(bridge)
    expect(f.gateway.cursor()).toBe(8)

    const command = { key: "cache-1", command: "id -u", reason: "you asked for it" }
    const gone = new AbortController()
    const first = bridge.hostCommand(command, gone.signal).catch((error) => error.name)
    const card = await vi.waitFor(() => {
      const found = f.sent.find(({ body }) => body.text?.includes("OURO ROOT HOST APPROVAL"))
      expect(found).toBeDefined()
      return { ...found!, messageId: 500 + f.sent.indexOf(found!) + 1 }
    })
    expect(card.body.text).toContain("host (why: you asked for it)")
    gone.abort()
    await expect(first).resolves.toBe("AbortError")
    const again = bridge.hostCommand(command)
    f.push({ update_id: 8, callback_query: { id: "tap-8", from: { id: 42 }, message: { message_id: card.messageId, chat: { id: 42 } }, data: card.body.reply_markup.inline_keyboard[0][0].callback_data } })
    // The tap is no business of the sense's.
    for (let index = 0; index < 5; index += 1) await expect(sense.poll(bridge, 0.2)).resolves.toEqual([])
    await expect(again).resolves.toMatchObject({ key: "cache-1", decision: "approved", ran: true, exitCode: 0, stdout: "0\n" })
    await expect(bridge.hostCommand(command)).resolves.toMatchObject({ decision: "approved", ran: true })
    expect(f.execute).toHaveBeenCalledOnce()
    expect(f.sent.filter(({ method, body }) => method === "sendMessage" && body.text.includes("OURO ROOT HOST APPROVAL"))).toHaveLength(1)
    expect(f.sent).toContainEqual({ method: "answerCallbackQuery", body: { callback_query_id: "tap-8" } })
    expect(f.gateway.cursor()).toBe(9)

    // An ordinary button still reaches the sense.
    f.push({ update_id: 9, callback_query: { id: "tap-9", from: { id: 42 }, message: { message_id: 3, chat: { id: 42 } }, data: "ouro:g:1:2" } })
    await expect(sense.poll(bridge, 60)).resolves.toMatchObject([{ callback_query: { data: "ouro:g:1:2" } }])
    await expect(bridge.hostCommand("{not json")).resolves.toMatchObject({ ok: false, error_code: 400 })
  })

  it("keeps to one card and one run when root's answer to the ask is lost and the bridge restarts", async () => {
    const f = await house()
    const first = await f.bridge()
    const sense = f.sense()
    f.push(words(7, "clear the made-up cache"))
    await sense.poll(first, 60)
    await sense.poll(first)
    const cards = () => f.sent.filter(({ method, body }) => method === "sendMessage" && body.text.includes("OURO ROOT HOST APPROVAL"))
    f.lost.add("host.approval")
    const command = { key: "cache-2", command: "id -u" }
    void first.hostCommand(command).catch(() => undefined)
    await vi.waitFor(() => expect(f.lost.size + (1 - cards().length)).toBe(0))
    await first.stop()

    const second = await f.bridge()
    const answer = second.hostCommand(command)
    const messageId = 500 + f.sent.indexOf(cards()[0]!) + 1
    f.push({ update_id: 8, callback_query: { id: "tap-8", from: { id: 42 }, message: { message_id: messageId, chat: { id: 42 } }, data: cards()[0]!.body.reply_markup.inline_keyboard[0][0].callback_data } })
    for (let index = 0; index < 5; index += 1) await expect(sense.poll(second, 0.2)).resolves.toEqual([])
    await expect(answer).resolves.toMatchObject({ decision: "approved", ran: true, stdout: "0\n" })
    expect(cards()).toHaveLength(1)
    expect(f.execute).toHaveBeenCalledOnce()
  })

  it("keeps a tap to itself when root's claim on it doesn't check out", async () => {
    const f = await house()
    const transport = f.connect()
    cleanUp.push(() => transport.api.stop())
    fs.mkdirSync(f.files, { recursive: true })
    const onHostTap = vi.fn()
    const altered = { ...transport, hostApproval: { ...transport.hostApproval!, callbackForUpdate: () => { throw new Error("signature") } } }
    const feed = createUpdateFeed({ transport: altered, filePath: path.join(f.files, "updates.json"), onHostTap })
    f.refusals.push(new Error("the spinner is gone already"))
    f.push({ update_id: 7, callback_query: { id: "tap-7", from: { id: 42 }, message: { message_id: 3, chat: { id: 42 } }, data: "anything" } }, words(8))
    await expect(feed.get(0, 60_000)).resolves.toEqual([words(8)])
    expect(onHostTap).toHaveBeenCalledOnce()
  })
})

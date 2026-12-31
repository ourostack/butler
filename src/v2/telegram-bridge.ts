import { randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import * as http from "node:http"
import * as path from "node:path"
import type { AddressInfo } from "node:net"
import { writeFileAtomicSync, writeJsonAtomicSync } from "@ouro.bot/cli/heart/atomic-file"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { isTelegramTestId, MAX_TELEGRAM_UPLOAD_BYTES, TELEGRAM_ALLOWED_UPDATES, type TelegramInputFile, type TelegramUpdate } from "@ouro.bot/cli/senses/telegram-client"
import type { ButlerGatewayTransport } from "../products/telegram-authority-transport"
import type { HostCommandAnswer, HostCommands } from "./host-command"

type Json = Record<string, unknown>
/** An answer as Telegram's Bot API gives it. */
export interface BotApiAnswer { status: number; body: Json }

const ok = (result: unknown): BotApiAnswer => ({ status: 200, body: { ok: true, result } })
const refuse = (status: number, description: string): BotApiAnswer => ({ status, body: { ok: false, error_code: status, description } })

// The largest upload plus its form fields.
const MAX_BODY_BYTES = MAX_TELEGRAM_UPLOAD_BYTES + 64 * 1024
// The sense gives a text 30 seconds and its host tries again within 15 more; an answer kept longer than that is no use.
const RETRY_FINDS_ANSWER_MS = 60_000
// Root's own service may be starting again, which takes seconds. Asking it in a tight loop wouldn't bring it back sooner.
const ROOT_DOWN_PAUSE_MS = 1_000

/** The fields root takes for each method (see `telegram.request` there). The sense sends no others, but for a topic. */
const FIELDS: Record<string, readonly string[]> = {
  getMe: [],
  sendMessage: ["chat_id", "text", "parse_mode", "reply_markup", "reply_parameters", "disable_notification"],
  editMessageText: ["chat_id", "message_id", "text", "parse_mode", "reply_markup"],
  sendPhoto: ["chat_id", "photo", "caption", "reply_parameters"],
  sendDocument: ["chat_id", "document", "caption", "reply_parameters"],
  sendChatAction: ["chat_id", "action"],
  setMessageReaction: ["chat_id", "message_id", "reaction"],
  answerCallbackQuery: ["callback_query_id", "text", "show_alert"],
  getFile: ["file_id"],
}

/** A Bot API request as root wants it, or why Telegram's rules or root's say no. */
export function rootRequest(method: string, params: Json, ownerChatId: string): { body: Json } | { refused: string } {
  const fields = FIELDS[method]
  if (!fields) return { refused: `Bad Request: the root service that holds this bot doesn't do ${method}` }
  const { message_thread_id: topic, ...rest } = params
  if (topic !== undefined) return { refused: "Bad Request: message thread not found; this bot only talks in private chats" }
  const extra = Object.keys(rest).filter((key) => !fields.includes(key))
  if (extra.length > 0) return { refused: `Bad Request: the root service that holds this bot doesn't take ${extra.join(", ")} in ${method}` }
  if (method === "editMessageText" && String(rest.chat_id) !== ownerChatId) return { refused: "Bad Request: message can't be edited; the root service allows edits in the owner's chat only" }
  // Root wants exactly `true` or nothing.
  if (rest.show_alert === false) delete rest.show_alert
  return { body: rest }
}

/** The fields of a request's body, with an upload as the file the transport hands to root. */
export async function readParams(contentType: string, bytes: Buffer): Promise<Json> {
  if (bytes.length === 0) return {}
  if (!contentType.startsWith("multipart/form-data")) {
    const value: unknown = JSON.parse(bytes.toString("utf8"))
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object")
    return value as Json
  }
  const form = await new Response(new Uint8Array(bytes), { headers: { "content-type": contentType } }).formData()
  const params: Json = {}
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") params[key] = key === "reply_parameters" ? JSON.parse(value) : value
    else params[key] = { kind: "telegram_input_file", name: value.name || "file", contentType: value.type, bytes: Buffer.from(await value.arrayBuffer()) } satisfies TelegramInputFile
  }
  return params
}

/** What a failed request to root means for the sense: "wait" and "nobody knows" are worth another try, a no isn't. */
export function failureAnswer(error: unknown): BotApiAnswer {
  const { code, message } = error as { code?: string; message?: string }
  // Nobody was there to take the request, so nothing was sent and sending it again is safe.
  if (code === "ENOENT" || code === "ECONNREFUSED") return { status: 429, body: { ...refuse(429, "Too Many Requests: the root service that holds this bot isn't running; retry after 2").body, parameters: { retry_after: 2 } } }
  if (code === "telegram_unanswered") return refuse(504, `Gateway Timeout: Telegram didn't answer, so this may have arrived (${message})`)
  const status = Number(/^telegram_(\d{3})$/u.exec(code ?? "")?.[1])
  if (status) return refuse(status, String(message))
  if (code === "request_failed") return refuse(400, "Bad Request: the root service that holds this bot refused this")
  // A dropped connection or an answer that can't be read: root may well have done it.
  return refuse(504, "Gateway Timeout: the root service's answer didn't come through, so this may have arrived")
}

/**
 * Telegram's getUpdates over root's one-at-a-time poll. An update is settled with root when the sense asks for a higher
 * number, which is how Telegram itself is told "received".
 *
 * The sense remembers the highest number it has had and asks for the next. Root's own test messages have numbers far
 * above Telegram's (`isTelegramTestId`), so one of those would make every later real message look like one it already
 * had. So the sense never sees a test number: it gets the number it asked for, and a real update keeps its own unless
 * that is already behind. Which number stands for which update is on disk before the sense sees it, and stays there until
 * root has the receipt, so a restart of either side neither loses an update nor gives one twice.
 */
export function createUpdateFeed(options: {
  transport: ButlerGatewayTransport
  filePath: string
  /** A tap on root's own approval card was settled here. */
  onHostTap(): void
  sleep?: (milliseconds: number) => Promise<void>
}): { get(offset: number, timeoutMs: number): Promise<TelegramUpdate[]> } {
  const { transport } = options
  const sleep = options.sleep ?? ((milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)))
  /** The number the sense knows an update by, under the number root knows it by. */
  const handed: Record<string, number> = existsSync(options.filePath) ? JSON.parse(readFileSync(options.filePath, "utf8")) as Record<string, number> : {}
  /** Why root gave nothing, while that lasts. */
  let failure: Error | null = null
  let pending: TelegramUpdate | null = null
  let polling: Promise<void> | null = null

  async function settleHostTap(update: TelegramUpdate): Promise<boolean> {
    const tap = update.callback_query
    if (!tap || (tap.data !== "root-host-callback" && !claimed(update))) return false
    // Root has put the outcome on the card already; this only stops the button's spinner, so its failure costs nothing.
    await transport.api.request("answerCallbackQuery", { callback_query_id: tap.id }).catch(() => undefined)
    await transport.settleTransport(update, "completed")
    options.onHostTap()
    return true
  }
  function claimed(update: TelegramUpdate): boolean {
    try { return transport.hostApproval!.callbackForUpdate(update).handled }
    // Root's claim doesn't check out. Such a tap is nothing the agent should read as an answer either.
    catch { return true }
  }

  /** Waits for the next update that is the sense's business. It outlives the request that started it. */
  async function poll(): Promise<void> {
    try {
      const [update] = await transport.api.request<TelegramUpdate[]>("getUpdates", { offset: 0, timeout: 50, allowed_updates: [...TELEGRAM_ALLOWED_UPDATES] })
      if (update && !await settleHostTap(update)) pending = update
      failure = null
    } catch (error) {
      failure = error as Error
      emitNervesEvent({ level: "warn", component: "senses", event: "senses.v2_bridge_poll_failed", message: "the root service gave no update; asking again", meta: { reason: (error as Error).message } })
      await sleep(ROOT_DOWN_PAUSE_MS)
    }
  }

  return {
    async get(offset, timeoutMs) {
      const deadline = sleep(timeoutMs).then(() => "late" as const)
      for (;;) {
        if (pending) {
          const rootId = pending.update_id
          let senseId = handed[rootId]
          if (senseId !== undefined && offset > senseId) {
            // Whether or not this gets through, root is asked afresh: it gives the update again if it isn't settled yet.
            const received = pending
            pending = null
            await transport.settleTransport(received, "completed").then(() => { delete handed[rootId] }).catch(async (error: Error) => {
              emitNervesEvent({ level: "warn", component: "senses", event: "senses.v2_bridge_settle_failed", message: "the root service didn't confirm a received update; asking again", meta: { reason: error.message } })
              await sleep(ROOT_DOWN_PAUSE_MS)
            })
            continue
          }
          if (senseId === undefined) {
            senseId = Math.max(isTelegramTestId(rootId) ? 0 : rootId, offset)
            writeJsonAtomicSync(options.filePath, { ...handed, [rootId]: senseId })
            handed[rootId] = senseId
          }
          return [{ ...pending, update_id: senseId }]
        }
        polling ??= poll().finally(() => { polling = null })
        if (await Promise.race([polling, deadline]) === "late") {
          // "Nothing new" would tell the sense that all is well while root is away.
          if (failure) throw failure
          return []
        }
      }
    },
  }
}

// `/bot<token>/<method>`, `/file/bot<token>/<path>` and `/<token>/host-command`; a token is 32 random bytes.
const ROUTE = /^\/(file\/bot|bot|)([A-Za-z0-9_-]{43})\/(.{1,512})$/u

/** The Bot API on 127.0.0.1 for one sense on this machine, in front of the root service. */
export async function startTelegramBridge(options: {
  transport: ButlerGatewayTransport
  hostCommands: HostCommands
  feed: { get(offset: number, timeoutMs: number): Promise<TelegramUpdate[]> }
  ownerChatId: string
  /** Where `bridge.json` and `telegram.token` go: `~/.ouro-cli/v2`. */
  directory: string
}): Promise<{ url: string; token: string; close(): Promise<void> }> {
  const token = randomBytes(32).toString("base64url")
  const wanted = Buffer.from(token)
  /** Texts on their way, and answers to one whose sender didn't wait for them, by what was sent. */
  const texts = new Map<string, Promise<BotApiAnswer>>()

  async function forward(method: string, body: Json): Promise<BotApiAnswer> {
    try { return ok(await options.transport.api.request(method, body)) } catch (error) { return failureAnswer(error) }
  }
  /**
   * Root sends in turn, so a text behind a slow upload can take longer than the sense waits, and its host then sends the
   * same text again. That second one gets the first one's answer, or the owner would read it twice.
   */
  async function sendText(body: Json, response: http.ServerResponse): Promise<BotApiAnswer> {
    const key = JSON.stringify(body)
    const sending = texts.get(key) ?? forward("sendMessage", body)
    texts.set(key, sending)
    const answer = await sending
    if (response.destroyed) setTimeout(texts.delete.bind(texts, key), RETRY_FINDS_ANSWER_MS).unref()
    else texts.delete(key)
    return answer
  }

  async function botMethod(method: string, request: http.IncomingMessage, response: http.ServerResponse): Promise<BotApiAnswer> {
    let params: Json
    try {
      params = await readParams(String(request.headers["content-type"] ?? ""), await readBody(request))
    } catch (error) {
      return error instanceof TooLarge ? refuse(413, "Request Entity Too Large: the root service that holds this bot takes files of up to 10 MB") : refuse(400, "Bad Request: can't parse the request")
    }
    if (method === "getUpdates") {
      const offset = Number(params.offset ?? 0)
      const wait = Number(params.timeout ?? 0)
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isFinite(wait) || wait < 0) return refuse(400, "Bad Request: offset or timeout is invalid")
      try {
        return ok(await options.feed.get(offset, Math.min(wait, 50) * 1_000))
      } catch (error) {
        // The sense asks again whatever this says, and only a plain no makes it tell anyone that messages don't get in.
        return refuse(400, String(failureAnswer(error).body.description))
      }
    }
    const mapped = rootRequest(method, params, options.ownerChatId)
    if ("refused" in mapped) return refuse(400, mapped.refused)
    return method === "sendMessage" ? sendText(mapped.body, response) : forward(method, mapped.body)
  }

  async function hostCommand(request: http.IncomingMessage): Promise<BotApiAnswer> {
    let asked: unknown
    try { asked = JSON.parse((await readBody(request)).toString("utf8")) } catch { return refuse(400, "Bad Request: send the command as JSON") }
    const answer: HostCommandAnswer = await options.hostCommands.ask(asked)
    return { status: 200, body: { ...answer } }
  }

  const server = http.createServer((request, response) => {
    const answer = (value: BotApiAnswer) => {
      response.writeHead(value.status, { "content-type": "application/json" }).end(JSON.stringify(value.body))
    }
    void (async () => {
      const [, kind, given, rest] = ROUTE.exec(request.url!) ?? []
      // Any program on this machine can reach the port. Without the token, which is new at each start, nothing is here.
      const route = given && timingSafeEqual(Buffer.from(given), wanted) ? `${request.method} ${kind}` : ""
      if (route === "POST bot") return answer(await botMethod(rest!, request, response))
      if (route === "POST " && rest === "host-command") return answer(await hostCommand(request))
      if (route === "GET file/bot") {
        try {
          const body = await options.transport.downloadFile(rest!)
          return void response.writeHead(200, { "content-type": body.headers.get("content-type") ?? "application/octet-stream" }).end(Buffer.from(await body.arrayBuffer()))
        } catch (error) {
          return answer(failureAnswer(error))
        }
      }
      response.writeHead(404).end()
    })().catch((error: Error) => {
      emitNervesEvent({ level: "error", component: "senses", event: "senses.v2_bridge_request_failed", message: "a bridge request failed", meta: { reason: error.message } })
      answer(refuse(500, "Internal Server Error: the bridge failed on this request"))
    })
  })
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })
  chmodSync(options.directory, 0o700)
  writeFileAtomicSync(path.join(options.directory, "telegram.token"), `${token}\n`)
  writeJsonAtomicSync(path.join(options.directory, "bridge.json"), { url, token, pid: process.pid })
  emitNervesEvent({ component: "senses", event: "senses.v2_bridge_listening", message: "Telegram bridge listening on loopback", meta: { port: (server.address() as AddressInfo).port } })
  return {
    url, token,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }),
  }
}

class TooLarge extends Error {}

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    // Read to its end all the same: a caller cut off in the middle would see a lost connection and send it all again.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk)
  }
  if (size > MAX_BODY_BYTES) throw new TooLarge()
  return Buffer.concat(chunks)
}

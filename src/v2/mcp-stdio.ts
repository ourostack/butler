import { createInterface } from "node:readline"
import type { Readable, Writable } from "node:stream"

/** The Model Context Protocol over stdin and stdout, as much of it as a server that only has tools needs. */
export const PROTOCOL_VERSION = "2025-11-25"

export interface McpTool {
  name: string
  description: string
  inputSchema: object
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
  _meta?: Record<string, unknown>
}

/** The turn a call comes from, as the engine says. */
export interface McpTurn {
  session: string
  /** The chat it is for: this one, or for a job or a timer the one that made it, where the engine asks its questions. */
  chat: string
  /** Whether it is the owner asking in his own Telegram chat: the only family there is on Telegram. */
  owner: boolean
  /** Whether it has the owner's trust there, or in a job. A job runs with the trust of the chat it was handed off in. */
  ownersWork: boolean
}

export interface McpCall {
  name: string
  args: Record<string, unknown>
  /** The same when the same message is worked on again, so what was done once isn't done twice. Null when the engine gives none. */
  key: string | null
  /** Null while the engine doesn't say. */
  turn: McpTurn | null
  signal: AbortSignal
  /** Tells the engine this call is still getting on, so it goes on waiting. */
  progress(message: string): void
}

export interface McpHandlers {
  version: string
  list(): McpTool[]
  call(call: McpCall): Promise<{ text: string; isError: boolean }>
}

type Dict = Record<string, unknown>
const dict = (value: unknown): Dict => (value !== null && typeof value === "object" ? value as Dict : {})

function turnOf(meta: Dict): McpTurn | null {
  const { session_id: session, trust, made_in: madeIn } = dict(meta["bot.ouroboros/turn"])
  if (typeof session !== "string") return null
  const chat = typeof madeIn === "string" ? madeIn : session
  const from = (place: string, ...kinds: string[]) => trust === "family" && kinds.includes(place.split(":")[0]!)
  return { session, chat, owner: from(session, "telegram"), ownersWork: from(chat, "telegram", "scheduled") }
}

/** Answers requests from `input` until it ends. What is still running then is told to stop. */
export async function serveMcp(handlers: McpHandlers, input: Readable, output: Writable): Promise<void> {
  const running = new Map<unknown, AbortController>()
  const send = (message: Dict): void => { output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`) }

  const callTool = async (id: unknown, params: Dict): Promise<Dict> => {
    const meta = dict(params._meta)
    const stop = new AbortController()
    running.set(id, stop)
    let steps = 0
    try {
      const key = meta["bot.ouroboros/idempotency-key"]
      const { text, isError } = await handlers.call({
        name: String(params.name), args: dict(params.arguments), key: typeof key === "string" ? key : null, turn: turnOf(meta), signal: stop.signal,
        progress: (message) => {
          if (meta.progressToken !== undefined) send({ method: "notifications/progress", params: { progressToken: meta.progressToken, progress: steps += 1, message } })
        },
      })
      return { content: [{ type: "text", text }], isError }
    } finally {
      running.delete(id)
    }
  }

  const answer = async (id: unknown, method: unknown, params: Dict): Promise<void> => {
    try {
      if (method === "initialize") send({ id, result: { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: "butler", version: handlers.version } } })
      else if (method === "ping") send({ id, result: {} })
      else if (method === "tools/list") send({ id, result: { tools: handlers.list() } })
      else if (method === "tools/call") send({ id, result: await callTool(id, params) })
      else send({ id, error: { code: -32601, message: `This server has no method ${String(method)}.` } })
    } catch (error) {
      send({ id, error: { code: -32603, message: String(error) } })
    }
  }

  for await (const line of createInterface({ input })) {
    let message: Dict
    try { message = dict(JSON.parse(line)) } catch { send({ id: null, error: { code: -32700, message: "That line isn't JSON." } }); continue }
    const params = dict(message.params)
    if (message.id !== undefined) void answer(message.id, message.method, params)
    else if (message.method === "notifications/cancelled") running.get(params.requestId)?.abort()
  }
  for (const stop of running.values()) stop.abort()
}

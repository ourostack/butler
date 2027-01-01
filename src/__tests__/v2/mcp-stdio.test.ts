import { PassThrough } from "node:stream"
import { describe, expect, it, onTestFinished } from "vitest"
import { serveMcp, type McpCall, type McpHandlers } from "../../v2/mcp-stdio"

function start(call: McpHandlers["call"] = async () => ({ text: "done", isError: false }), list: McpHandlers["list"] = () => []) {
  const input = new PassThrough()
  const output = new PassThrough()
  const said: Record<string, unknown>[] = []
  output.on("data", (chunk) => { for (const line of String(chunk).trim().split("\n")) said.push(JSON.parse(line) as Record<string, unknown>) })
  const ended = serveMcp({ version: "1.2.3", list, call }, input, output)
  onTestFinished(() => { input.end() })
  const say = (message: unknown) => { input.write(`${typeof message === "string" ? message : JSON.stringify(message)}\n`) }
  const heard = (count: number) => expect.poll(() => said.length).toBe(count)
  return { say, said, heard, ended, input }
}

describe("the tools server's protocol", () => {
  it("introduces itself, answers a ping, lists its tools and refuses what it doesn't have", async () => {
    const { say, said, heard } = start(undefined, () => [{ name: "look", description: "Looks.", inputSchema: {}, annotations: {} }])
    say({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    say({ jsonrpc: "2.0", method: "notifications/initialized" })
    say({ jsonrpc: "2.0", id: 2, method: "ping" })
    say({ jsonrpc: "2.0", id: 3, method: "tools/list" })
    say({ jsonrpc: "2.0", id: 4, method: "resources/list" })
    say("not json")
    say("null")
    await heard(5)
    expect(said).toEqual(expect.arrayContaining([
      { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "butler", version: "1.2.3" } } },
      { jsonrpc: "2.0", id: 2, result: {} },
      { jsonrpc: "2.0", id: 3, result: { tools: [{ name: "look", description: "Looks.", inputSchema: {}, annotations: {} }] } },
      { jsonrpc: "2.0", id: 4, error: { code: -32601, message: "This server has no method resources/list." } },
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "That line isn't JSON." } },
    ]))
  })

  it("passes on the call, its key and whose turn it is, and tells the engine it gets on", async () => {
    const calls: McpCall[] = []
    const { say, said, heard } = start(async (call) => { calls.push(call); call.progress("waiting"); return { text: "yes", isError: false } })
    const turn = (session_id: unknown, trust: string, made_in?: string) => ({ "bot.ouroboros/turn": { session_id, trust, made_in } })
    say({ id: 1, method: "tools/call", params: { name: "look", arguments: { at: "shelf" }, _meta: { progressToken: 7, "bot.ouroboros/idempotency-key": "k1", ...turn("telegram:42", "family") } } })
    await heard(2)
    expect(said).toEqual([
      { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: 7, progress: 1, message: "waiting" } },
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "yes" }], isError: false } },
    ])
    say({ id: 2, method: "tools/call", params: { name: "look", _meta: turn("telegram:43", "friend") } })
    say({ id: 3, method: "tools/call", params: { name: "look", _meta: turn("a2a:did:key:z", "family") } })
    say({ id: 4, method: "tools/call", params: { name: "look", _meta: turn(undefined, "family") } })
    say({ id: 5, method: "tools/call", params: { name: "look", _meta: turn("scheduled:handoff-1", "family") } })
    say({ id: 6, method: "tools/call", params: { name: "look", _meta: turn("scheduled:handoff-2", "family", "telegram:42") } })
    say({ id: 7, method: "tools/call", params: { name: "look", _meta: turn("scheduled:handoff-3", "family", "a2a:did:key:z") } })
    await heard(8)
    expect(calls.map(({ args, key, turn: from }) => ({ args, key, turn: from }))).toEqual([
      { args: { at: "shelf" }, key: "k1", turn: { session: "telegram:42", chat: "telegram:42", owner: true, ownersWork: true } },
      { args: {}, key: null, turn: { session: "telegram:43", chat: "telegram:43", owner: false, ownersWork: false } },
      { args: {}, key: null, turn: { session: "a2a:did:key:z", chat: "a2a:did:key:z", owner: false, ownersWork: false } },
      { args: {}, key: null, turn: null },
      { args: {}, key: null, turn: { session: "scheduled:handoff-1", chat: "scheduled:handoff-1", owner: false, ownersWork: false } },
      { args: {}, key: null, turn: { session: "scheduled:handoff-2", chat: "telegram:42", owner: false, ownersWork: true } },
      { args: {}, key: null, turn: { session: "scheduled:handoff-3", chat: "a2a:did:key:z", owner: false, ownersWork: false } },
    ])
  })

  it("answers with the error when a call breaks, and stops a call that is cancelled or whose engine has gone", async () => {
    const stopped: unknown[] = []
    const { say, said, heard, ended, input } = start(({ name, signal }) => new Promise((_, reject) => {
      if (name === "broken") throw new Error("it broke")
      signal.addEventListener("abort", () => { stopped.push(name); reject(new Error("stopped")) })
    }))
    say({ id: 1, method: "tools/call", params: { name: "broken" } })
    await heard(1)
    expect(said[0]).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32603, message: "Error: it broke" } })
    say({ id: 2, method: "tools/call", params: { name: "slow" } })
    say({ method: "notifications/cancelled", params: { requestId: 9 } })
    say({ method: "notifications/cancelled", params: { requestId: 2 } })
    await heard(2)
    say({ id: 3, method: "tools/call", params: { name: "left" } })
    input.end()
    await ended
    expect(stopped).toEqual(["slow", "left"])
  })
})

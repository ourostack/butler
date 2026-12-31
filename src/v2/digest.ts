import * as fs from "node:fs"
import * as path from "node:path"
import type { ToolContext, ToolDefinition } from "@ouro.bot/cli/repertoire/tools-base"
import { houseSweepDir } from "../repertoire/house-sweep"
import { houseDigestToolDefinition, houseSweepToolDefinition, setHouseCareToolDeps } from "../repertoire/tools-house-care"
import type { House } from "./house"
import { noticesTo, sendThere } from "./notices"
import type { McpCall, McpTurn } from "./mcp-stdio"

/**
 * On v2 the engine sends, so a digest reaches the owner in two steps. `house_digest_send` checks it, notes its findings as
 * told and hands out the text, which the agent sends; the same tool then takes the word that it was sent. In between the
 * digest is kept here, and everything that asks about digests brings it up again, so one cut off halfway is neither lost
 * nor followed by a second one before someone has looked in the chat.
 */
interface HandedOut { id: string; text: string; at: string }

const file = (agentRoot: string): string => path.join(houseSweepDir(agentRoot), "handed-out-digest.json")
const waiting = (agentRoot: string): HandedOut | null => (fs.existsSync(file(agentRoot)) ? JSON.parse(fs.readFileSync(file(agentRoot), "utf8")) as HandedOut : null)

const { function: v1 } = houseDigestToolDefinition.tool
const { properties } = v1.parameters as { properties: Record<string, object> }

export const digestTool: ToolDefinition = {
  ...houseDigestToolDefinition,
  tool: {
    type: "function",
    function: {
      name: v1.name,
      description: "Give the owner ONE short house-care digest, only when the latest house_sweep left findings that need their choice. It takes two calls. First give finding_ids from that sweep: it checks them and returns the digest as to_send, which you send with send_message, word for word. Then call it again with sent_digest_id, so it's known the owner has it. The digest is the findings' own summaries, each with its own why: what you looked at and what only the owner can give. A finding without a why is left out, because the owner has nothing to decide there. lead_in is an optional single line of at most 140 characters placed above them; it never says what could not be found, because a finding says that. It is refused when no valid finding id is given, when a finding was already told unchanged, and when a daily digest already went out today.",
      parameters: {
        type: "object",
        properties: { ...properties, sent_digest_id: { type: "string", description: "The digest_id of the digest you have just sent, or found in the owner's chat. Give nothing else with it." } },
        additionalProperties: false,
      },
    },
  },
}

async function handOut(house: House, { id, text, at }: HandedOut, again: boolean, turn: McpTurn | null): Promise<object> {
  // One the owner asked for in their own chat goes there, whoever else takes the ones nobody asked for.
  const first = turn?.owner ? null : noticesTo(house.agentRoot)
  if (first) {
    return {
      sent: false, digest_id: id, to_send: text, send_to: `${first.sense}:${first.conversation}`,
      next: `${again ? `This digest was handed to you at ${at} and never marked as sent. Look in that chat first: if it's there, don't send it again. If it isn't, send` : "Send"} to_send word for word to ${sendThere(first, "send it to the owner's Telegram chat")}. Then call house_digest_send with sent_digest_id ${id}. No other digest is made until then.`,
    }
  }
  const telegram = (await house.owner().catch(() => null))?.externalIds.find(({ provider, externalId }) => provider === "telegram-user" && /^\d+$/u.test(externalId))
  return {
    sent: false, digest_id: id, to_send: text,
    ...(telegram ? { send_to: `telegram:${telegram.externalId}` } : {}),
    next: `${again ? `This digest was handed to you at ${at} and never marked as sent. Look in the owner's Telegram chat first: if it's there, don't send it again. If it isn't, send` : "Send"} to_send word for word to the owner's Telegram chat with send_message. Then call house_digest_send with sent_digest_id ${id}. No other digest is made until then.`,
  }
}

/** The digest of a turn of his own takes the day's one slot. In a chat someone asked for it, so that one doesn't. */
const scheduled = (turn: McpTurn | null): boolean => !turn || !/^(?:telegram|a2a):/u.test(turn.session)

export async function sendDigest(house: House, call: McpCall): Promise<string> {
  const { agentRoot, agentName } = house
  const before = waiting(agentRoot)
  const sentId = call.args.sent_digest_id
  if (sentId !== undefined) {
    if (before?.id !== sentId) return JSON.stringify({ recorded: false, note: before ? `The digest that waits to be marked as sent is ${before.id}.` : "No digest waits to be marked as sent, so there is nothing left to do." })
    fs.rmSync(file(agentRoot))
    return JSON.stringify({ sent: true, recorded: true })
  }
  if (before) return JSON.stringify(await handOut(house, before, true, call.turn))
  setHouseCareToolDeps({
    notifyOwner: () => async ({ noticeId, text }) => {
      fs.writeFileSync(file(agentRoot), JSON.stringify({ id: noticeId, text, at: new Date().toISOString() } satisfies HandedOut), { mode: 0o600 })
    },
  })
  const context = { agentRoot, agentName, ...(scheduled(call.turn) ? { autonomousTurnKind: "await", autonomousAwaitName: "house-care-sweep" } : {}) } as unknown as ToolContext
  const result = await houseDigestToolDefinition.handler(call.args as Record<string, string>, context)
  const handed = waiting(agentRoot)
  return handed ? JSON.stringify({ ...await handOut(house, handed, false, call.turn), ...JSON.parse(result) as object, sent: false }) : result
}

/** The sweep, also when his keys can't be read: it then says it couldn't check the server, and still checks the rest. */
export async function sweepHouse(house: House): Promise<string> {
  const { agentRoot, agentName } = house
  const sanctuary = await house.sanctuary().catch(() => undefined)
  const report = await houseSweepToolDefinition.handler({}, { agentRoot, agentName, sanctuary } as unknown as ToolContext)
  const unsent = waiting(agentRoot)
  return unsent ? JSON.stringify({ unsent_digest: await handOut(house, unsent, true, null), ...JSON.parse(report) as object }) : report
}

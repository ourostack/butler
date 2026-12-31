import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { bestEventTimestamp, extractEventText, loadSessionEnvelopeFile, selectEffectiveSessionEvents, type SessionEvent } from "@ouro.bot/cli/heart/session-events"
import { filesIn, isoSeconds, listOf, objectOf, textOf, writeJson, writeText, type Json, type MovePlaces } from "./move-home"
import type { Person } from "./move-people"

/** One thing said in a Telegram chat. */
export interface Said { at: string; from: "them" | "him"; words: string }

/** Where v2 keeps what a message's own turn was told, as `render_turn_context` in engine/crates/ouro-mind/src/prompt.rs writes it. */
const CONTEXT_OPENS = "<turn_context source=\"harness\" scope=\"current_turn\">"

/** The tools v1 answers with, and where each keeps the words that reached the chat. */
const ANSWERS: Record<string, string> = { settle: "answer", speak: "message", surface: "content", send_message: "content" }

function wordsOf(event: SessionEvent): string {
  const said = [extractEventText(event)]
  for (const call of event.role === "assistant" ? event.toolCalls : []) {
    // A send_message saved in this chat went to this chat only when its id says so (outbound-record.ts).
    if (call.function.name === "send_message" && !call.id.startsWith("sent_")) continue
    try { said.push(textOf(objectOf(JSON.parse(call.function.arguments))[ANSWERS[call.function.name]!])) } catch { /* a call cut off halfway said nothing */ }
  }
  if (event.role === "user" && event.attachments.length > 0) said.push(`(sent with it: ${event.attachments.join(", ")})`)
  return said.map((part) => part.trim()).filter(Boolean).join("\n")
}

const inOrder = (said: Said[]): Said[] => said.sort((a, b) => a.at.localeCompare(b.at))

/** What was said with this person on Telegram on v1, oldest first. Notes the harness slipped in as if they had said them are left out. */
export function saidOnV1(bundle: string, { record, telegram }: Person): Said[] {
  const folders = [textOf(record.id), ...telegram.map((id) => `telegram-user:${id}`)]
  const said = folders.flatMap((folder) => filesIn(path.join(bundle, "state", "sessions", folder, "telegram"), ".json")).flatMap((file) => {
    const events = selectEffectiveSessionEvents(loadSessionEnvelopeFile(file)?.events ?? [])
    return events.filter(({ role, provenance }) => role === "assistant" || (role === "user" && provenance.captureKind !== "synthetic"))
      .map((event): Said => ({ at: isoSeconds(new Date(bestEventTimestamp(event))), from: event.role === "user" ? "them" : "him", words: wordsOf(event) }))
  })
  return inOrder(said.filter(({ words }) => words))
}

/** The name v2 saves a session under (`session_file_stem` in engine/crates/ouro-arc/src/retention.rs). */
export function sessionFileStem(session: string): string {
  const clean = session.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64)
  return clean === session ? clean : `${clean.slice(0, 55)}-${createHash("sha256").update(session).digest("hex").slice(0, 8)}`
}
const historyFile = (bundle: string, chat: string): string => path.join(bundle, "state", "sessions", `${sessionFileStem(`telegram:${chat}`)}.history.json`)

/** What was said in a chat on v2 since `since`. An answer has the time of the message it answered. */
export function saidOnV2(bundle: string, chat: string, since: string): Said[] {
  let messages: unknown
  // v2 renames this file into place without flushing it, so a power cut can leave it torn. That mustn't stop a way back.
  try { messages = JSON.parse(fs.readFileSync(historyFile(bundle, chat), "utf8")) } catch { return [] }
  let at = ""
  const said: Said[] = []
  for (const { role, content } of listOf(messages)) {
    const words: string[] = []
    for (const block of listOf(content)) {
      const text = textOf(block.type === "tool_use" && block.name === "send_message" ? objectOf(block.input).text : block.text)
      if (text.startsWith(CONTEXT_OPENS)) at = /^time_utc: (\S+)$/mu.exec(text)?.[1] ?? at
      else if (text) words.push(text)
    }
    if (at > since && words.length > 0) said.push({ at, from: role === "user" ? "them" : "him", words: words.join("\n") })
  }
  return said
}

/** Both, each thing once. */
export function together(...parts: Said[][]): Said[] {
  return inOrder([...new Map(parts.flat().map((said) => [JSON.stringify([said.at, said.from, said.words]), said])).values()])
}

/** Words a person wrote can't pass for the harness's own note of who wrote (`neutralize_turn_context_tags`). */
const plain = (words: string): string => words.replace(/<(?=\/?turn_context)/giu, "&lt;")

/**
 * The chat as v2 stores one, for it to go on in. v2 starts a chat it has no record of from this file (`load_own_history` in
 * engine/crates/ouro-daemon/src/lib.rs), so nothing is written into its database.
 */
export function historyFor({ record, name }: Person, said: Said[]): Json[] {
  const trust = textOf(record.trustLevel).replace(/^./u, (letter) => letter.toUpperCase()) || "Stranger"
  // A model's conversation begins with the person.
  const first = said.findIndex(({ from }) => from === "them")
  return (first < 0 ? [] : said.slice(first)).map(({ at, from, words }) => ({
    role: from === "them" ? "user" : "assistant",
    content: [
      ...(from === "them" ? [{ type: "text", text: `${CONTEXT_OPENS}\ntime_utc: ${at}\nsense: telegram\nsender: ${plain(name)} (friend_id: ${textOf(record.id)})\ntrust: ${trust}\n</turn_context>` }] : []),
      { type: "text", text: plain(words) },
    ],
  }))
}

export function writeHistory(bundle: string, chat: string, history: Json[]): void {
  const file = historyFile(bundle, chat)
  writeText(file, JSON.stringify(history))
  // The file's name is a stand-in for the chat's; this says which chat it is.
  writeJson(path.join(bundle, "state", "session-ids", `${path.basename(file, ".history.json")}.json`), { session_id: `telegram:${chat}` })
}

/** The chat as notes, a file a day, because his search reads his notes and not his chats. */
export function writeChatNotes(places: MovePlaces, { record, name }: Person, said: Said[]): void {
  const days = Map.groupBy(said, ({ at }) => at.slice(0, 10))
  for (const [day, lines] of days) {
    const file = path.join(places.chatNotes, `${day}-${textOf(record.id).replace(/[^A-Za-z0-9_-]/gu, "_")}.md`)
    writeText(file, `# Telegram with ${name}, ${day} (times are UTC)\n\n${lines.map(({ at, from, words }) => `${at.slice(11, 16)} ${from === "them" ? name : "Me"}: ${words}`).join("\n\n")}\n`)
    // His search dates what it finds by this.
    const last = new Date(lines.at(-1)!.at)
    fs.utimesSync(file, last, last)
  }
}

import * as fs from "node:fs"
import * as path from "node:path"
import { parseAwaitFile, renderAwaitFile, type AwaitFile } from "@ouro.bot/cli/heart/awaiting/await-parser"
import { filesIn, isoSeconds, objectOf, oneLine, readJson, textOf, writeJson, writeText, type Json, type MovePlaces } from "./move-home"
import { isOwner, type NotCarried, type Person } from "./move-people"
import { noticesTo, sendThere, type NoticesTo } from "./notices"

/** The daily house care, which each release brings and which never ends. */
const HOUSE_CARE = "house-care-sweep"
/** The house check, which v1 runs every 15 minutes with no model. On v2 a habit is always a model turn, and the house runner makes this check. */
const HEALTH_FILE = "habits/sanctuary-health.md"
const MOVED_FROM = "moved_from"

export interface Wait { name: string; as: "habit" | "task"; id: string }
export interface Waits { waits: Wait[]; notCarried: NotCarried[]; often: string[] }
interface Asked { who: string; chat?: { sense: string; conversation: string }; trust: string; by: string; first?: NoticesTo & { instead: string } }

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 }
/** How far apart v1 looks, in ms, or null when this is no rhythm v1 runs (parseCadenceToMs in src/heart/daemon/cadence.ts). */
function rhythmMs(cadence: string | null): number | null {
  const [, count, unit] = /^(\d+)([mhd])$/u.exec(textOf(cadence)) ?? []
  return Number(count) > 0 ? Number(count) * UNITS[unit!]! : null
}
const timeOf = (value: unknown): number | null => { const at = Date.parse(textOf(value)); return Number.isFinite(at) ? at : null }

/** Who asked for this, and the chat to answer them in. One that names nobody is his own, and his owner hears of it, as on v1. */
function askedBy(wait: AwaitFile, people: Person[], first: NoticesTo | null): Asked | null {
  const named = people.find(({ record }) => record.id === wait.filed_for_friend_id)
  const person = named ?? people.find(isOwner)
  if (!person) return null
  const did = textOf(objectOf(objectOf(person.record.agentMeta).a2a).did)
  const conversation = person.telegram[0]
  const asked: Asked = {
    who: person.name,
    chat: conversation ? { sense: "telegram", conversation } : did ? { sense: "a2a", conversation: did } : undefined,
    trust: textOf(person.record.trustLevel) || "stranger",
    by: named ? `${person.name} (friend_id: ${textOf(person.record.id)})` : "",
  }
  // What nobody asked for goes where the owner has his notices go.
  return named || !first ? asked : { ...asked, chat: { sense: first.sense, conversation: first.conversation }, first: { ...first, instead: tell(asked) } }
}

const tell = ({ who, chat, first }: Asked): string =>
  first ? `tell ${sendThere(first, first.instead)}` : chat ? `tell ${who} with \`send_message\` (sense \`${chat.sense}\`, conversation \`${chat.conversation}\`)` : `tell ${who} when you next can`

function history(state: Json): string {
  const checked = textOf(state.last_checked)
  return checked ? `You last looked at ${checked}${textOf(state.last_observation) ? ` and saw: ${oneLine(state.last_observation)}` : ""}.` : "You haven't looked yet."
}

/** What he is told at each look: v1's own words for a wait, with v2's way to end it. */
function lookText(wait: AwaitFile, id: string, asked: Asked, state: Json, deadline: number | null, often: boolean): string {
  const end = `end this with \`tune_habit\` (id \`${id}\`, status \`cancelled\`)`
  return [
    `You are waiting for this: ${oneLine(wait.condition)}`,
    wait.body,
    `${asked.by ? `${asked.who} asked for it` : "You set this up yourself"}${wait.created_at ? ` on ${wait.created_at}` : ""}. ${history(state)}`,
    `Look now, then do one of these:\n- It has happened: ${tell(asked)}, in plain words and with what you just checked, then ${end}.\n- Not yet, or you can't tell: \`rest\`, with one line on what you saw.\n- It can't happen until your owner decides something: ask them that, with what you already tried, then \`rest\`.`,
    deadline === null ? "" : `It ends on ${isoSeconds(new Date(deadline))}. The first time you look after that and it still hasn't happened, ${tell(asked)} that it didn't happen in time and what you last saw, then ${end}.`,
    often ? "Every look is a model turn. If a script can check this, start it with `shell` and `wake_on: \"line\"`, so that you are woken only when something changes, and cancel this habit." : "",
  ].filter(Boolean).join("\n\n")
}

/** The daily house care's own steps, with v2's way to finish a run where v1's was. A test holds this against the file that ships. */
export function houseCareForV2(body: string): string {
  return body
    .replace(/It never resolves: .*?do not ask the owner through it\./su, "It never ends: keep it running once a day. Do not ask the owner through it; what is theirs to decide goes in the digest.")
    .replace(/Finish with resolve_await verdict 'no' and one line:/u, "Finish with `rest`, and as its reason one line:")
}

const header = (fields: Record<string, string>): string => `---\n${Object.entries(fields).filter(([, value]) => value).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\n`

/** A habit's name of our own: never one he already has, and never one v2 passes over as a log (`is_operational_habit_file`). */
function habitId(places: MovePlaces, name: string): string {
  let id = name === HOUSE_CARE ? name : `${name.replace(/[^A-Za-z0-9_-]/gu, "-")}-watch`
  const taken = () => { const file = path.join(places.bundle, "habits", `${id}.md`); return fs.existsSync(file) && !new RegExp(`^${MOVED_FROM}: `, "mu").test(fs.readFileSync(file, "utf8")) }
  while (taken()) id = `${id}-2`
  return id
}

/** The task as v2's own store has it (`ScheduledTask` in engine/crates/ouro-arc/src/schedule.rs). Its importer reads arc/scheduled-tasks. */
export function writeTask(places: MovePlaces, id: string, title: string, prompt: string, at: Date, now: Date, asked?: Asked): void {
  writeJson(path.join(places.bundle, "arc", "scheduled-tasks", `${id}.json`), {
    id, title, prompt, schedule: isoSeconds(at), next_run_ms: at.getTime(), last_run_ms: null, enabled: true, one_shot: true, status: "active", created_at_ms: now.getTime(), trust: asked?.trust ?? "family",
    ...(asked?.chat ? { target_sense: asked.chat.sense, target_conversation_id: asked.chat.conversation } : {}),
  })
}

/**
 * v2 passes over awaiting/ without a word. Each thing he waits for becomes a habit with the same rhythm, which costs what it did:
 * v1 also ran a model turn at each look. One that only has a time to look again, or that ran out, becomes a task that runs once.
 */
export function carryWaits(places: MovePlaces, people: Person[], now: Date): Waits {
  const found: Waits = { waits: [], notCarried: [], often: [] }
  const first = noticesTo(places.bundle)
  for (const file of filesIn(path.join(places.bundle, "awaiting"), ".md")) {
    const wait = parseAwaitFile(fs.readFileSync(file, "utf8"), file)
    if (wait.status !== "pending") continue
    const asked = askedBy(wait, people, first) ?? { who: "your owner", trust: "family", by: "" }
    const state = readJson(path.join(places.bundle, "state", "awaits", `${wait.name}.json`))
    const looked = timeOf(state.last_checked)
    const every = rhythmMs(wait.cadence)
    const wake = timeOf(wait.wake_at)
    const age = rhythmMs(wait.max_age)
    const made = timeOf(wait.created_at)
    const deadline = age !== null && made !== null ? made + age : null
    const id = habitId(places, wait.name)
    const title = oneLine(wait.condition) || wait.name
    const over = deadline !== null && deadline <= now.getTime()
    if (every !== null && !over) {
      const care = wait.name === HOUSE_CARE
      const often = every < UNITS.h!
      // The day's time stays what it was: v1 looks a day after it last looked.
      const daily = new Date(looked ?? now)
      const ahead = wake !== null && wake > (looked ?? 0)
      const last = ahead ? wake - every : looked
      writeText(path.join(places.bundle, "habits", `${id}.md`), header({
        title: care ? "Daily house care" : title,
        cadence: care ? `${daily.getUTCMinutes()} ${daily.getUTCHours()} * * *` : textOf(wait.cadence),
        status: "active",
        lastRun: last === null ? "" : isoSeconds(new Date(last)),
        trust: asked.trust === "family" ? "" : asked.trust,
        habit_origin: asked.by && asked.chat ? JSON.stringify({ kind: "requested", by: asked.by, chat: `${asked.chat.sense}:${asked.chat.conversation}`, at_ms: made ?? now.getTime() }) : "",
        [MOVED_FROM]: `awaiting/${path.basename(file)}`,
      }) + `${care ? houseCareForV2(wait.body) : lookText(wait, id, asked, state, deadline, often)}\n`)
      found.waits.push({ name: wait.name, as: "habit", id })
      if (often) found.often.push(`\`${id}\` looks every ${textOf(wait.cadence)}`)
      continue
    }
    const at = over ? now.getTime() : wake ?? deadline
    if (at === null) {
      found.notCarried.push({ what: `waiting for: ${title}`, why: "it has no rhythm, no time to look again and no end, so nothing woke you for it before either" })
      continue
    }
    writeTask(places, id, title, [
      `You were waiting for this: ${title}`, wait.body, history(state),
      `This is the ${over || at === deadline ? "end of the wait" : "time you set to look again"}. Look once more, then ${tell(asked)} whether it has happened, with what you just checked.${over || at === deadline || deadline === null ? "" : ` If it hasn't, set the next look yourself with \`schedule_task\`; the wait ends on ${isoSeconds(new Date(deadline))}.`}`,
    ].filter(Boolean).join("\n\n"), new Date(at), now, asked)
    found.waits.push({ name: wait.name, as: "task", id })
  }
  return found
}

/**
 * Keeps v2 from running the house check as a model turn, and leaves its file as each release installs it, for v1. v2 never takes a
 * habit up again that its store has as cancelled, whatever the file says later (`sync_habits` in engine/crates/ouro-arc/src/habits.rs),
 * and the import is what puts the habit in the store. So the file says cancelled just while `importing` runs. The text to put back
 * comes from the backup, so a stop in between loses nothing.
 */
export function withHealthHabitCancelled<T>(places: MovePlaces, importing: () => T): T {
  const file = path.join(places.bundle, HEALTH_FILE)
  if (!fs.existsSync(file)) return importing()
  const text = fs.readFileSync(path.join(places.before, HEALTH_FILE), "utf8")
  writeText(file, text.replace(/^status:.*\n/mu, "").replace(/^---\n/u, "---\nstatus: cancelled\n"))
  try { return importing() } finally { writeText(file, text) }
}
/** For a move that was stopped while the import ran. */
export function restoreHealthHabit(places: MovePlaces): void {
  const saved = path.join(places.before, HEALTH_FILE)
  if (fs.existsSync(saved)) writeText(path.join(places.bundle, HEALTH_FILE), fs.readFileSync(saved, "utf8"))
}

const PAUSED_BY_THE_MOVE = "paused_by_the_move"
const ASKS_FIRST = "This is off because every round is a model turn, which your owner may pay for, and you had none of these before. Start it only when your owner asks for it and knows what it costs."
/** What v2 runs for an agent by itself unless the folder has a habit of that name (`sync_habit_store` in the engine's ouro-daemon/src/lib.rs). */
const ROUNDS: [id: string, title: string, cadence: string, body: string][] = [
  ["heartbeat", "Heartbeat", "30m", "Your regular round. Look at what changed, and at the promises coming due. Take the next step on what is yours to do now, and write down what should outlast this turn. Message a person only if they would want to hear it now. If nothing changed, rest."],
  ["ax-review", "AX review", "weekly", "Run `ouro-v2 ax usage --days 30 --json`. Find the tool you trip over most, and report what would fix it with `report_failure`. If nothing stands out, rest."],
]
/** Leaves v2's own rounds off until his owner wants them, so a move to v2 adds nothing to what they pay. One he has already, on or off, stays as it is. */
export function keepRoundsOff(places: MovePlaces): void {
  for (const [id, title, cadence, body] of ROUNDS) {
    const file = path.join(places.bundle, "habits", `${id}.md`)
    if (!fs.existsSync(file)) writeText(file, `${header({ title, cadence, status: "paused", [PAUSED_BY_THE_MOVE]: "true" })}${ASKS_FIRST}\n\n${body}\n`)
  }
}

const movedFrom = (habit: string): string | undefined => new RegExp(`^${MOVED_FROM}: awaiting/(.+)\\.md$`, "mu").exec(habit)?.[1]

/** Which of the waits he brought along are over on v2: the habit was ended or deleted, or the task has run. The house care never is. */
export function waitsEnded(places: MovePlaces, waits: Wait[], liveTasks: string[]): string[] {
  return waits.filter(({ name, as, id }) => {
    if (name === HOUSE_CARE) return false
    const file = path.join(places.bundle, "habits", `${id}.md`)
    return as === "task" ? !liveTasks.includes(id) : !fs.existsSync(file) || /^status: *cancelled/mu.test(fs.readFileSync(file, "utf8"))
  }).map(({ name }) => name)
}

/** Tells v1 when he last looked and last ran each habit on v2, so it doesn't do the same again at its first start. */
export function noteRuns(places: MovePlaces, ran: Record<string, string>): void {
  for (const [habit, at] of Object.entries(ran)) {
    const file = path.join(places.bundle, "habits", `${habit}.md`)
    if (!fs.existsSync(file)) continue
    const wait = movedFrom(fs.readFileSync(file, "utf8"))
    const state = path.join(places.bundle, "state", wait ? "awaits" : "habits", `${wait ?? habit}.json`)
    // A habit's record needs every field v1 gives it; a wait's needs only this one.
    writeJson(state, { schemaVersion: 1, name: wait ?? habit, ...(wait ? {} : { activeOperationId: null, latestRunId: null, latestReceiptLocator: null }), ...readJson(state), ...(wait ? { last_checked: at } : { lastRun: at }), updatedAt: at })
  }
}

/** Takes the habits the move made away again. A wait that ended on v2 is filed as done, so v1 doesn't tell anybody a second time. */
export function returnWaits(places: MovePlaces, ended: string[], now: Date): void {
  for (const file of filesIn(path.join(places.bundle, "habits"), ".md")) {
    const text = fs.readFileSync(file, "utf8")
    if (movedFrom(text) || new RegExp(`^${PAUSED_BY_THE_MOVE}: `, "mu").test(text)) fs.rmSync(file)
  }
  for (const name of ended) {
    const source = path.join(places.bundle, "awaiting", `${name}.md`)
    if (!fs.existsSync(source)) continue
    const { body, name: _name, ...fields } = parseAwaitFile(fs.readFileSync(source, "utf8"), source)
    writeText(path.join(places.bundle, "awaiting", ".done", `${name}.md`), renderAwaitFile({ ...fields, status: "canceled", canceled_at: now.toISOString(), cancel_reason: "it ended while he ran on the new engine" }, body))
    fs.rmSync(source)
  }
}

export interface Reminder { id: string; title: string; prompt: string; at: string }
/** What he set for a time on v2 wakes him at that time on v1 too, as a wait. */
export function setReminders(places: MovePlaces, reminders: Reminder[], now: Date): void {
  for (const { id, title, prompt, at } of reminders) {
    writeText(path.join(places.bundle, "awaiting", `${id.replace(/[^A-Za-z0-9_-]/gu, "-")}.md`), renderAwaitFile(
      { condition: `the time has come for: ${title}`, cadence: "1d", mode: "full", status: "pending", created_at: now.toISOString(), wake_at: at },
      `You set this for ${at} while you ran on the new engine. Once it is that time the condition is met. Do what it says, then resolve this wait.\n\n${prompt}`))
  }
}

import * as fs from "node:fs"
import * as path from "node:path"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { writeSanctuaryGitExclude } from "../heart/daemon/sanctuary-bundle-migration"
import { historyFor, saidOnV1, saidOnV2, together, writeChatNotes, writeHistory, type Said } from "./move-chat"
import { filesIn, isObject, listOf, objectOf, oneLine, placesOf, readJson, readOwnJson, textOf, writeJson, writeText, type Json, type MoveHome, type MovePlaces } from "./move-home"
import { a2aAddress, introduceTo, keepA2AKey, listPeers, readPeople, talksToAgents, withdraw, type NotCarried } from "./move-people"
import { carryWaits, keepRoundsOff, noteRuns, restoreHealthHabit, returnWaits, setReminders, waitsEnded, withHealthHabitCancelled, writeTask, type Reminder, type Wait } from "./move-waits"

// Moves an existing Butler's home to the v2 engine and back. Nothing else may be running on that home: both are called while
// his container is stopped, or first thing in a new one. Each may be run again, also after one that was cut off anywhere: the
// record says which way it was going, every step reads what is there now, and a step done twice changes nothing.

export interface Ran { status: number | null; stdout: string; stderr: string }
export interface MoveDeps {
  now: () => Date
  /** Runs `ouro-v2` or `git`. */
  run: (command: string, args: string[]) => Ran
  /** This machine's part of his vault. Throws when the vault can't be read. */
  machineConfig: (agent: string) => Promise<Json>
  /** Whether this container has the key his folder is pushed to GitHub with. */
  syncKeyMounted: () => boolean
  /** Called when a step has ended; the tests stop there. */
  afterStep?: (step: string) => void
}

export interface MoveRecord {
  /** `to-v2` and `to-v1` mean one was cut off, and the next call finishes it. */
  state: "v1" | "to-v2" | "v2" | "to-v1"
  at?: string
  /** When the way back began, and whether he had really moved by then. */
  backAt?: string
  lived?: boolean
  /** What the home was like before, and what it leaves out. */
  backup?: string
  leftOut?: string
  waits?: Wait[]
  people?: number
  agents?: number
  messages?: number
  notCarried?: NotCarried[]
  /** Why his A2A key isn't in place yet. The next `to-v2` tries again. */
  a2aKeyWaits?: string
  /** What his settings were last given here as `senses.a2a.modelBilling`, or `owner` when the word there is his owner's. */
  modelBilling?: "by-use" | "plan" | "owner"
}

/** What happened on v2 that v1 has to know. `keptFor` is the way back it was read on: by the end of that one the store and the habits are gone. */
interface FromV2 { said?: Record<string, Said[]>; keptFor?: string; closed?: string[]; ended?: string[]; ran?: Record<string, string>; reminders?: Reminder[] }

/** Everything the move or v2 changes in a home that v1 needs as it was. */
const SAVED = ["agent.json", "bundle-meta.json", ".gitignore", ".git/config", "a2a", "arc", "awaiting", "friends", "habits"]
const LEFT_OUT = "state/ (his v1 chats, policy and logs), because v2 adds its own files beside them and changes none; psyche/, desk/, skills/ and house/, because what he writes there on v2 stays his; and the vault, which isn't changed"

/** git's ssh for his folder, as v1 passes it (SYNC_SSH_COMMAND in the harness's src/heart/sync.ts): only that program can read the key. */
const SYNC_SSH = "sudo -n -u ouro-sync /usr/local/libexec/ouro-sync-ssh"
/** In parts, because the build looks for every program named whole, and this one comes with the house tools. */
const HOUSE_TOOLS = ["/opt/ouro", "dist", "v2", "tools-server.js"].join("/")

const AFTER_THE_MOVE = "after-the-move"

export const recordOf = (places: MovePlaces): MoveRecord => ({ state: "v1", ...readJson(places.record) })

/** Whether v1 would take this bundle for v2's and refuse it (isV2Bundle in the harness's src/heart/daemon/v2-bundle.ts). */
export function looksLikeV2({ bundle, database, agentJson }: MovePlaces): boolean {
  return readJson(path.join(bundle, "bundle-meta.json")).engine === "rust-v2" || fs.existsSync(database) || isObject(readJson(agentJson).providerFallback)
}

function mustRun(deps: MoveDeps, command: string, args: string[]): string {
  const { status, stdout, stderr } = deps.run(command, args)
  if (status !== 0) throw new Error(`${command} ${args[0]} did not work: ${(stderr.trim() || stdout.trim()).slice(-600)}`)
  return stdout
}

const MEDIA_TOOLS = ["audio_rule", "blocklist", "blocklist_stalled", "chain_health", "diagnose_and_fix", "episodes", "fill_missing", "indexer_search", "manual_import", "monitor", "play_or_resolve", "quality_profile", "queue", "release_grab", "release_profile", "release_search", "request", "request_status", "search", "search_now", "watch_history"]
const OWN_TOOLS = [
  "call_app", "failure_reports", "house_digest_send", "house_sweep", "report_failure", "sanctuary_get_download_queue", "sanctuary_get_install_state", "sanctuary_get_media_optimization", "sanctuary_host_execute",
  "sanctuary_resume_download_queue", "sanctuary_search_media_catalog", "steward_policy_manage", "unraid_check_services", "unraid_get_container_logs", "unraid_get_disks", "unraid_get_notifications", "unraid_get_storage",
  "unraid_get_system", "unraid_list_containers", "unraid_restart_container", "unraid_restart_container_with_approval",
]
/**
 * The tools he sees without looking for them. v2 starts each turn with a few of its own (FRONT in the engine's toolset/discovery.rs) and
 * hides the rest behind a search; the house and its films are what he is asked about, so those stay in view as they are on v1.
 */
export const FRONT_TOOLS = [
  "send_message", "shell", "read_file", "look_up", "web_search", "peek_session", "hand_off", "load_skill", "schedule_task", "track_promise", "friend_note_write",
  ...OWN_TOOLS.map((name) => `mcp__butler__${name}`), ...MEDIA_TOOLS.map((name) => `mcp__media__media_${name}`),
]

/** His settings as v2 needs them. v2 reads v1's names for the two models, so those stay. */
export function settingsForV2(config: Json): Json {
  const next = structuredClone(config)
  const senses = objectOf(next.senses)
  next.senses = senses
  senses.telegram = { ...objectOf(senses.telegram), enabled: true }
  if (talksToAgents(config)) senses.a2a = { ...a2aAddress({}), ...objectOf(senses.a2a), enabled: true }
  // v1's one list is for both models. v2 wants it named for each, and says nothing about a list it can't use.
  if (Array.isArray(next.providerFallback)) next.providerFallback = { enabled: true, outward: next.providerFallback, inner: next.providerFallback }
  next.mcpServers = { ...objectOf(next.mcpServers), butler: { command: "node", args: [HOUSE_TOOLS], requireApproval: true } }
  // A new release brings his engine with it, and nothing in his container may be replaced.
  next.autoUpdate = false
  next.desk ??= false
  next.frontTools ??= FRONT_TOOLS
  return next
}

/** Whether his folder has the place `sync` would push it to. A new home has none until its owner gives it one. */
function hasRemote({ bundle }: MovePlaces, deps: MoveDeps, { sync }: Json): boolean {
  if (!fs.existsSync(path.join(bundle, ".git"))) return false
  const { status, stdout } = deps.run("git", ["-C", bundle, "remote"])
  // When git fails nobody knows, and a backup that works must not be switched off for that.
  return status !== 0 || stdout.split("\n").includes(textOf(objectOf(sync).remote) || "origin")
}
const withSync = (config: Json, enabled: boolean): Json => ({ ...config, sync: { ...objectOf(config.sync), enabled } })

/** The same settings for v1, with what was changed on v2 kept. `before` is null once the way back got past the backup. Another word than `modelBilling` is his owner's, and stays. */
export function settingsForV1(config: Json, before: Json | null, modelBilling?: MoveRecord["modelBilling"]): Json {
  const next = structuredClone(config)
  for (const [v2, v1] of [["outward", "humanFacing"], ["inner", "agentFacing"]] as const) {
    if (!isObject(next[v2])) continue
    next[v1] = next[v2]
    delete next[v2]
  }
  if (isObject(next.providerFallback)) next.providerFallback = listOf(next.providerFallback.outward)
  const servers = objectOf(next.mcpServers)
  delete servers.butler
  if (Object.keys(servers).length === 0) delete next.mcpServers
  const a2a = objectOf(objectOf(next.senses).a2a)
  delete a2a.listen
  delete a2a.publicUrl
  if (a2a.modelBilling === modelBilling) delete a2a.modelBilling
  for (const key of ["autoUpdate", "desk", "frontTools"]) if (before && !(key in before)) delete next[key]
  return next
}

/** Copies what will change, whole or not at all. One from a move whose record is lost is not this home as it is now, so it is put aside. */
function backUp(places: MovePlaces): void {
  if (fs.existsSync(places.before)) return
  const partial = `${places.before}.partial`
  fs.rmSync(partial, { recursive: true, force: true })
  fs.mkdirSync(partial, { recursive: true, mode: 0o700 })
  for (const name of SAVED.filter((each) => fs.existsSync(path.join(places.bundle, each)))) fs.cpSync(path.join(places.bundle, name), path.join(partial, name), { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  writeText(path.join(partial, "README.txt"), `What the Butler's files were like before he moved to the v2 engine: ${SAVED.join(", ")}.\nLeft out: ${LEFT_OUT}.\nTo go back, run: node /opt/ouro/dist/v2/move-main.js back-to-v1\n`)
  fs.renameSync(partial, places.before)
}
const stamp = (date: Date): string => date.toISOString().replace(/[:.]/gu, "-")
function putBackupAside(places: MovePlaces, when: string): void {
  if (fs.existsSync(places.before)) fs.renameSync(places.before, `${places.before}-${when}`)
}

/**
 * Lets v2's own sync push his folder: it stops when git has state/, and it has no way of its own to pass the key's program. A
 * repository that is broken is no reason to keep him from starting, so that is said instead.
 */
function setUpSync(places: MovePlaces, deps: MoveDeps): NotCarried[] {
  const git = (...args: string[]) => mustRun(deps, "git", ["-C", places.bundle, ...args])
  const settings = readOwnJson(places.agentJson)
  // v1 leaves a folder with nowhere to push to alone. v2 would try every three minutes, and say each time that it can't.
  if (objectOf(settings.sync).enabled === true && !hasRemote(places, deps, settings)) writeJson(places.agentJson, withSync(settings, false))
  try {
    writeSanctuaryGitExclude(places.bundle)
    if (!fs.existsSync(path.join(places.bundle, ".git"))) return []
    const ignore = path.join(places.bundle, ".gitignore")
    const rules = fs.existsSync(ignore) ? fs.readFileSync(ignore, "utf8") : ""
    if (!/^\/?state\/?$/mu.test(rules)) writeText(ignore, `${rules}${rules && !rules.endsWith("\n") ? "\n" : ""}state/\n`)
    if (git("ls-files", "-z", "--", "state")) git("rm", "-r", "-f", "-q", "--cached", "--", "state")
    if (deps.syncKeyMounted()) {
      git("config", "core.sshCommand", SYNC_SSH)
      git("config", "ssh.variant", "ssh")
    }
    return []
  } catch (error) { return [{ what: "pushing my folder to GitHub", why: oneLine((error as Error).message) }] }
}
/** v1 passes the program itself, so nothing needs to be left behind. git answers 5 when a setting isn't there. */
function undoSync(places: MovePlaces, deps: MoveDeps): void {
  if (!fs.existsSync(path.join(places.bundle, ".git"))) return
  if (deps.run("git", ["-C", places.bundle, "config", "--get", "core.sshCommand"]).stdout.trim() !== SYNC_SSH) return
  for (const key of ["core.sshCommand", "ssh.variant"]) deps.run("git", ["-C", places.bundle, "config", "--unset", key])
}

/** Has v2 take in his promises, cares and episodes. */
function importArc(places: MovePlaces, deps: MoveDeps): NotCarried[] {
  const arc = path.join(places.bundle, "arc")
  // v1's marks that a write is under way. No v1 is running, so one that is still here was left by a process that was killed.
  for (const entry of fs.readdirSync(arc, { recursive: true, withFileTypes: true })) if (entry.name === ".mutation") fs.rmSync(path.join(entry.parentPath, entry.name), { recursive: true, force: true })
  // The starter bundle's word about the folder. v2 would report it as a record it can't read.
  fs.rmSync(path.join(arc, "README.md"), { force: true })
  const said = objectOf(objectOf(JSON.parse(withHealthHabitCancelled(places, () => mustRun(deps, "ouro-v2", ["migrate-arc", "--bundle", places.bundle, "--json"])))).data)
  return (Array.isArray(said.quarantined) ? said.quarantined : []).map((file) => ({ what: String(file), why: "v2 can't read it; a copy is in state/quarantine" }))
}

/** Puts his A2A key and address in place. A vault that is away only puts this off: his chat with his owner doesn't wait for it. */
async function setUpA2A(places: MovePlaces, agent: string, deps: MoveDeps): Promise<string | undefined> {
  const settings = readOwnJson(places.agentJson)
  if (!talksToAgents(settings)) return undefined
  let config: Json
  try { config = await deps.machineConfig(agent) } catch (error) { return `his vault can't be read: ${oneLine((error as Error).message)}` }
  const senses = objectOf(settings.senses)
  writeJson(places.agentJson, { ...settings, senses: { ...senses, a2a: { ...objectOf(senses.a2a), enabled: true, ...a2aAddress(config) } } })
  return keepA2AKey(places, agent, config) ?? undefined
}

/** The only provider here that comes with a plan. Each of the others takes an API key, and every call adds to somebody's bill. */
const ON_A_PLAN = "github-copilot"

/**
 * Has his card tell other agents whether his model is billed by use: each message they send him starts a turn. It goes by the models he
 * answers with, not by their backups, and is read at each start because his owner can give him another model. A key can also come from a
 * plan, which doesn't show here, so a word his owner put there stays until they take it out. Answers what the record keeps of it.
 */
function sayWhoPays(places: MovePlaces, given: MoveRecord["modelBilling"]): MoveRecord["modelBilling"] {
  const settings = readOwnJson(places.agentJson)
  const providers = [settings.outward ?? settings.humanFacing, settings.inner ?? settings.agentFacing].map((model) => textOf(objectOf(model).provider)).filter(Boolean)
  if (!talksToAgents(settings) || providers.length === 0) return given
  const word = providers.every((provider) => provider === ON_A_PLAN) ? "plan" : "by-use"
  const senses = objectOf(settings.senses)
  const a2a = objectOf(senses.a2a)
  if (a2a.modelBilling !== undefined && (given === "owner" || ![word, given].includes(a2a.modelBilling as string))) return "owner"
  if (a2a.modelBilling === word) return word
  writeJson(places.agentJson, { ...settings, senses: { ...senses, a2a: { ...a2a, enabled: true, modelBilling: word } } })
  return word
}

/** v1's own marks of when it had cut a chat short. He wrote none of them, and a home that has run for months has one for each day. */
const V1_WORKINGS = "arc/flight-recorder/context-loss-sentinel/"

function movedNote(at: string, waits: Wait[], often: string[], left: NotCarried[]): string {
  const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n")
  const notCarried = left.filter(({ what }) => !what.startsWith(V1_WORKINGS))
  return [
    `# I moved to a new engine on ${at}`,
    "What came with me: who I am, what I know about people, my notes, diary and skills, my promises and cares (`cares.md`), my chat on Telegram, and what I was waiting for. `desk_search` finds older messages, in `telegram-history/`.",
    waits.length > 0 ? `What I was waiting for is a habit or a scheduled task now, with the same text and times:\n${list(waits.map(({ name, as, id }) => `\`${name}\` is the ${as === "habit" ? "habit" : "scheduled task"} \`${id}\``))}\nWhere older notes say \`resolve_await\`: \`tune_habit\` with status \`cancelled\` ends one.` : "",
    often.length > 0 ? `These look so often that they cost many model turns. If a script can check it, start one with \`shell\` and \`wake_on\`, then cancel the habit:\n${list(often)}` : "",
    notCarried.length > 0 ? `What didn't come with me:\n${list(notCarried.map(({ what, why }) => `${what}: ${why}`))}` : "",
  ].filter(Boolean).join("\n\n") + "\n"
}

/**
 * Moves the home to v2, or finishes doing so. On one that is there already it only tries again for an A2A key that waited, lets v2
 * push his folder, since his owner can have given it a place on GitHub since, and sees what his card says of who pays for his model.
 */
export async function toV2(where: MoveHome, deps: MoveDeps): Promise<MoveRecord> {
  const places = placesOf(where)
  const save = (record: MoveRecord): MoveRecord => { writeJson(places.record, record); return record }
  const step = <T>(name: string, result: T): T => { deps.afterStep?.(name); return result }
  if (recordOf(places).state === "to-v1") await backToV1(where, deps)
  let record = recordOf(places)
  if (record.state === "v2") {
    setUpSync(places, deps)
    keepRoundsOff(places)
    const { a2aKeyWaits: waited, modelBilling: given, ...rest } = record
    const modelBilling = sayWhoPays(places, given)
    if (!waited && modelBilling === given) return record
    const a2aKeyWaits = waited && await setUpA2A(places, where.agent, deps)
    return save({ ...rest, ...(a2aKeyWaits ? { a2aKeyWaits } : {}), ...(modelBilling ? { modelBilling } : {}) })
  }
  if (record.state === "v1") {
    putBackupAside(places, stamp(deps.now()))
    // What was said on v2 before stays part of the chat. The rest was for one way back.
    const { said }: FromV2 = readJson(places.fromV2)
    writeJson(places.fromV2, { said })
    // The way back takes out the word given here, so one that is there now is his owner's.
    const ownersWord = objectOf(objectOf(readOwnJson(places.agentJson).senses).a2a).modelBilling !== undefined
    record = save({ state: "to-v2", at: deps.now().toISOString(), ...(ownersWord ? { modelBilling: "owner" } : {}) })
    step("record", null)
  }
  const at = record.at!
  const now = new Date(at)
  step("backup", backUp(places))
  step("settings", writeJson(places.agentJson, settingsForV2(readOwnJson(places.agentJson))))
  const { people, unread } = readPeople(places.bundle)
  step("people", introduceTo(people, at))
  const peers = step("peers", listPeers(places, people))
  const kept: FromV2 = readJson(places.fromV2)
  let messages = 0
  for (const person of people) {
    const said = together(saidOnV1(places.bundle, person), person.telegram.flatMap((chat) => kept.said?.[chat] ?? []))
    messages += said.length
    const history = historyFor(person, said)
    if (history.length > 0) for (const chat of person.telegram) writeHistory(places.bundle, chat, history)
    writeChatNotes(places, person, said)
  }
  step("chat", null)
  fs.mkdirSync(path.join(places.bundle, "arc"), { recursive: true })
  const { waits, notCarried, often } = carryWaits(places, people, now)
  const left = [...unread, ...peers.notCarried, ...notCarried]
  // Only when something needs him: it costs one turn.
  if (left.length > 0 || often.length > 0) writeTask(places, AFTER_THE_MOVE, "You moved to a new engine", "You run on a new engine now. Read `desk/_record/notes/moved-to-the-new-engine.md`: it says what came with you, what didn't, and what looks too often. Keep this short: change a look that is too often if that is simple, and leave what didn't come with you until somebody needs it. Tell your owner only what needs them, in one short message, or `rest`.", now, now)
  keepRoundsOff(places)
  step("waits", null)
  left.push(...step("sync", setUpSync(places, deps)))
  const quarantined = step("arc", importArc(places, deps))
  const a2aKeyWaits = step("a2a", await setUpA2A(places, where.agent, deps))
  const modelBilling = sayWhoPays(places, record.modelBilling)
  left.push(...quarantined)
  step("note", writeText(places.movedNote, movedNote(at, waits, often, left)))
  emitNervesEvent({ component: "daemon", event: "daemon.butler_moved_to_v2", message: "moved the Butler's home to the v2 engine", meta: { waits: waits.length, people: people.length, messages, notCarried: left.length } })
  return save({ state: "v2", at, backup: places.before, leftOut: LEFT_OUT, waits, people: people.length, agents: peers.listed, messages, notCarried: left, ...(a2aKeyWaits ? { a2aKeyWaits } : {}), ...(modelBilling ? { modelBilling } : {}) })
}

const CLOSED = /fulfilled|kept|cancel|moot|lapsed|done|returned|released|let_go|closed|dropped/u
const isClosed = (promise: Json): boolean => Boolean(promise.closedAt || promise.fulfilledAt) || CLOSED.test(textOf(promise.status))
const promiseText = (promise: Json): string => oneLine(promise.content) || oneLine(promise.delegatedContent) || oneLine(promise.title) || JSON.stringify(promise)

interface Row { id: string; lane: string; body: string }
interface Store { promises: { id: string; inner: boolean; body: Json }[]; tasks: Json[]; ran: Record<string, string> }

function readStore(file: string): Store {
  const database = openDatabase(file, { fileMustExist: true })
  try {
    const rows = (what: string) => (database.prepare(`SELECT ${what} ORDER BY id`).all() as Row[]).map(({ id, lane, body }) => ({ id, inner: lane === "inner", body: objectOf(JSON.parse(body)) }))
    const ran: Record<string, string> = {}
    for (const { habit_id: habit, ran_at_ms: at } of rows("id, body FROM habit_receipts").map(({ body }) => body)) {
      const when = new Date(Number(at)).toISOString()
      if (when > (ran[String(habit)] ?? "")) ran[String(habit)] = when
    }
    return { promises: rows("id, lane, body FROM obligations"), tasks: rows("id, body FROM scheduled_tasks").map(({ body }) => body), ran }
  } finally { database.close() }
}

const isLive = (task: Json): boolean => task.enabled === true && ["active", "running", "interrupted"].includes(textOf(task.status))
/** v1's promises from before the move, by their place in arc/obligations. */
const promisesBefore = (places: MovePlaces): string[] => ["", "inner/"].flatMap((lane) => filesIn(path.join(places.before, "arc", "obligations", lane), ".json").map((file) => `${lane}${path.basename(file, ".json")}`))

/**
 * Reads from v2 what v1 can't: what he promised, kept, set for later, looked at and said there. Done once in a way back, since
 * the later steps take away what it reads.
 */
function keepFromV2(places: MovePlaces, record: MoveRecord): void {
  const earlier: FromV2 = readJson(places.fromV2)
  const on = record.backAt!
  const { waits = [], notCarried = [] } = record
  if (earlier.keptFor === on || !fs.existsSync(places.database)) return
  const { people } = readPeople(places.bundle)
  const said: Record<string, Said[]> = { ...earlier.said }
  for (const person of people) for (const chat of person.telegram) said[chat] = together(said[chat] ?? [], saidOnV2(places.bundle, chat, record.at!))
  const kept: FromV2 = { said, keptFor: on }
  const lists: [string, string[]][] = []
  try {
    const { promises, tasks, ran } = readStore(places.database)
    const old = promisesBefore(places)
    const place = ({ id, inner }: Store["promises"][number]) => `${inner ? "inner/" : ""}${id}`
    const open = promises.filter(({ body }) => !isClosed(body))
    // v2 deletes a promise a month after it was settled, so one that came along and is gone was settled too. That holds only for
    // a move that ended, and not for a file v2 couldn't take in.
    const unread = notCarried.map(({ what }) => what)
    const came = record.lived ? old.filter((id) => !unread.includes(`arc/obligations/${id}.json`)) : []
    const live = tasks.filter(isLive)
    const own = live.filter(({ id }) => id !== AFTER_THE_MOVE && !waits.some((wait) => wait.id === id))
    // Another person's words never become his own to act on, so those are only written down.
    const reminders = own.filter((task) => task.one_shot === true && (task.trust === "family" || task.own === true))
    kept.closed = came.filter((id) => !open.some((promise) => place(promise) === id))
    kept.ended = waitsEnded(places, waits, live.map(({ id }) => textOf(id)))
    kept.ran = ran
    kept.reminders = reminders.map((task) => ({ id: textOf(task.id), title: oneLine(task.title), prompt: textOf(task.prompt), at: new Date(Number(task.next_run_ms)).toISOString() }))
    lists.push(
      ["Promises I made there and haven't kept yet", open.filter((promise) => !old.includes(place(promise))).map(({ body }) => promiseText(body))],
      ["What I had set for a time. I'm still woken for each of these", kept.reminders.map(({ title, at }) => `${title}, at ${at}`)],
      ["What else I had scheduled there. Nothing wakes me for these now, so set up again what still matters", own.filter((task) => !reminders.includes(task)).map((task) => `${oneLine(task.title)} (${textOf(task.schedule)})`)],
    )
  } catch (error) { lists.push(["What I promised or scheduled there couldn't be read. A copy of the store is in ~/.ouro-cli/v2", [oneLine((error as Error).message)]]) }
  const cares = path.join(places.bundle, "cares.md")
  // The time is in its name, so a second way back on one day leaves the first one's note.
  writeText(path.join(places.notes, `from-the-new-engine-${stamp(new Date(on))}.md`), [
    `# What I took on while I ran on the new engine, until ${on}`,
    "I run on my old engine again. It doesn't know these by itself.",
    ...lists.filter(([, lines]) => lines.length > 0).map(([title, lines]) => `${title}:\n${lines.map((line) => `- ${line}`).join("\n")}`),
    fs.existsSync(cares) ? `What I care about, as I had it in \`cares.md\`:\n\n${fs.readFileSync(cares, "utf8").trim()}` : "",
    "What was said on Telegram meanwhile is in `telegram-history/`.",
  ].filter(Boolean).join("\n\n") + "\n")
  writeJson(places.fromV2, kept)
}

/** Gives v1 its own records back, and closes there what he settled on v2, so he doesn't do it twice. */
function restoreArc(places: MovePlaces, now: string): void {
  const saved = path.join(places.before, "arc")
  const arc = path.join(places.bundle, "arc")
  if (!fs.existsSync(saved)) return
  const partial = path.join(places.bundle, ".arc.tmp-move")
  fs.rmSync(partial, { recursive: true, force: true })
  fs.cpSync(saved, partial, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  for (const id of (readJson(places.fromV2) as FromV2).closed ?? []) {
    const file = path.join(partial, "obligations", `${id}.json`)
    const settled = id.startsWith("inner/") ? { status: "returned", returnedAt: Date.parse(now) } : { status: "fulfilled", fulfilledAt: now, updatedAt: now, latestNote: "Settled while I ran on the new engine." }
    writeJson(file, { ...readJson(file), ...settled })
  }
  fs.rmSync(arc, { recursive: true, force: true })
  fs.renameSync(partial, arc)
}

/**
 * v1's own file again, without the marks it takes for v2's: a backup of a home that was on v2 already has them too. v1 also checks
 * the version in it, which v2 replaces, and that nobody else can read it, which v2 doesn't keep.
 */
function restoreMeta(places: MovePlaces): void {
  const file = path.join(places.bundle, "bundle-meta.json")
  const saved = path.join(places.before, "bundle-meta.json")
  const { engine: _engine, previousEngine: _previous, migrations: _migrations, ...rest } = readJson(fs.existsSync(saved) ? saved : file)
  writeJson(file, rest)
  fs.chmodSync(file, 0o600)
}

/** His settings as v2 left them, or as they were before when those can't be read, so a torn file can't keep him on neither engine. */
function restoreSettings(places: MovePlaces, deps: MoveDeps, { modelBilling }: MoveRecord): void {
  const saved = path.join(places.before, "agent.json")
  const before = fs.existsSync(saved) ? readJson(saved) : null
  const now = readJson(places.agentJson)
  if (Object.keys(now).length === 0 && !before) throw new Error(`${places.agentJson} can't be read, and there is no backup of it. Correct it, then run this again.`)
  const settings = settingsForV1(Object.keys(now).length > 0 ? now : before!, before, modelBilling)
  // The move switched this off because there was nowhere to push to. Where there is somewhere, off is what somebody chose.
  const switchedOff = objectOf(before?.sync).enabled === true && objectOf(settings.sync).enabled === false && !hasRemote(places, deps, settings)
  writeJson(places.agentJson, switchedOff ? withSync(settings, true) : settings)
}

/** Moves v2's store and chats out of the bundle, where v1 would refuse to start beside the store. They are copied, because the two folders are separate mounts. */
function putStoreAside(places: MovePlaces, folder: string): void {
  const store = ["-wal", "-shm", ""].map((ending) => `${places.database}${ending}`).filter((file) => fs.existsSync(file))
  for (const file of [...filesIn(path.join(places.bundle, "state", "sessions"), ".history.json"), ...store]) {
    fs.cpSync(file, path.join(folder, path.basename(file)))
    fs.rmSync(file)
  }
  // It names a process, and in the next container another one has that number.
  fs.rmSync(path.join(places.bundle, "state", "daemon.json"), { force: true })
}

/** Moves the home back to v1, or finishes doing so. It needs neither v2, his vault nor the network, so nothing that broke v2 can stop it. */
export async function backToV1(where: MoveHome, deps: MoveDeps): Promise<MoveRecord> {
  const places = placesOf(where)
  const save = (record: MoveRecord): MoveRecord => { writeJson(places.record, record); return record }
  const step = (name: string, _done: void): void => deps.afterStep?.(name)
  const found = recordOf(places)
  if (found.state === "v1" && !looksLikeV2(places)) return found
  // Kept through a way back that is cut off: when he moved, since everything said later was said on v2, and when this began.
  const record = save({ ...found, state: "to-v1", at: found.at ?? new Date(0).toISOString(), backAt: found.backAt ?? deps.now().toISOString(), lived: found.lived ?? found.state === "v2" })
  const now = new Date(record.backAt!)
  step("record", undefined)
  step("keep", keepFromV2(places, record))
  const { said = {}, ended = [], ran = {}, reminders = [] }: FromV2 = readJson(places.fromV2)
  noteRuns(places, ran)
  returnWaits(places, ended, now)
  setReminders(places, reminders, now)
  step("waits", restoreHealthHabit(places))
  const { people } = readPeople(places.bundle)
  step("people", withdraw(people))
  step("settings", restoreSettings(places, deps, record))
  step("arc", restoreArc(places, now.toISOString()))
  step("sync", undoSync(places, deps))
  fs.rmSync(places.chatNotes, { recursive: true, force: true })
  fs.rmSync(places.movedNote, { force: true })
  for (const person of people) writeChatNotes(places, person, person.telegram.flatMap((chat) => said[chat] ?? []))
  step("chat", undefined)
  // v1 has the key in his vault. A copy left here would be an old one if he is given a new key.
  step("a2a", fs.rmSync(places.a2aKeys, { recursive: true, force: true }))
  step("meta", restoreMeta(places))
  step("store", putStoreAside(places, path.join(places.kept, `store-${stamp(now)}`)))
  step("backup", putBackupAside(places, stamp(now)))
  emitNervesEvent({ component: "daemon", event: "daemon.butler_moved_back_to_v1", message: "moved the Butler's home back to the v1 engine", meta: { people: people.length } })
  return save({ state: "v1", at: now.toISOString() })
}

/** Where the home stands. It changes nothing. */
export function moveStatus(where: MoveHome): MoveRecord & { looksLikeV2: boolean } {
  const places = placesOf(where)
  return { ...recordOf(places), looksLikeV2: looksLikeV2(places) }
}

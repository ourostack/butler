import * as fs from "node:fs"
import * as path from "node:path"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { writeSanctuaryGitExclude } from "../heart/daemon/sanctuary-bundle-migration"
import { historyFor, saidOnV1, saidOnV2, together, writeChatNotes, writeHistory, type Said } from "./move-chat"
import { filesIn, isObject, listOf, objectOf, oneLine, placesOf, readJson, readOwnJson, textOf, writeJson, writeText, type Json, type MoveHome, type MovePlaces } from "./move-home"
import { a2aAddress, introduceTo, keepA2AKey, listPeers, readPeople, talksToAgents, withdraw, type NotCarried } from "./move-people"
import { carryWaits, restoreHealthHabit, returnWaits, withHealthHabitCancelled, writeTask, type Wait } from "./move-waits"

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
}

/** What v2 needs to know of what happened on it, for the way back. */
interface FromV2 { said?: Record<string, Said[]>; closed?: string[] }

/** Everything the move or v2 changes in a home that v1 needs as it was. */
const SAVED = ["agent.json", "bundle-meta.json", ".gitignore", ".git/config", "a2a", "arc", "awaiting", "friends", "habits"]
const LEFT_OUT = "state/ (his v1 chats, policy and logs), because v2 adds its own files beside them and changes none; psyche/, desk/, skills/ and house/, because what he writes there on v2 stays his; and the vault, which isn't changed"

/** git's ssh for his folder, as v1 passes it (SYNC_SSH_COMMAND in the harness's src/heart/sync.ts): only that program can read the key. */
const SYNC_SSH = "sudo -n -u ouro-sync /usr/local/libexec/ouro-sync-ssh"
/** In parts, because the build looks for every program named whole, and this one comes with the house tools. */
const HOUSE_TOOLS = ["/opt/ouro", "dist", "v2", "tools-server.js"].join("/")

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
  return next
}

/** The same settings for v1, with what was changed on v2 kept. `before` is null once the way back got past the backup. */
export function settingsForV1(config: Json, before: Json | null): Json {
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
  for (const key of ["autoUpdate", "desk"]) if (before && !(key in before)) delete next[key]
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
function putBackupAside(places: MovePlaces, now: Date): void {
  if (fs.existsSync(places.before)) fs.renameSync(places.before, `${places.before}-${stamp(now)}`)
}

/**
 * Lets v2's own sync push his folder: it stops when git has state/, and it has no way of its own to pass the key's program. A
 * repository that is broken is no reason to keep him from starting, so that is said instead.
 */
function setUpSync(places: MovePlaces, deps: MoveDeps): NotCarried[] {
  const git = (...args: string[]) => mustRun(deps, "git", ["-C", places.bundle, ...args])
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

function movedNote(at: string, waits: Wait[], often: string[], notCarried: NotCarried[]): string {
  const list = (lines: string[]) => lines.map((line) => `- ${line}`).join("\n")
  return [
    `# I moved to a new engine on ${at}`,
    "What came with me: who I am, what I know about people, my notes, diary and skills, my promises and cares (`cares.md`), my chat on Telegram, and what I was waiting for. `search_notes` finds older messages, in `telegram-history/`.",
    waits.length > 0 ? `What I was waiting for is a habit or a scheduled task now, with the same text and times:\n${list(waits.map(({ name, as, id }) => `\`${name}\` is the ${as === "habit" ? "habit" : "scheduled task"} \`${id}\``))}\nWhere older notes say \`resolve_await\`: \`tune_habit\` with status \`cancelled\` ends one.` : "",
    often.length > 0 ? `These look so often that they cost many model turns. If a script can check it, start one with \`shell\` and \`wake_on\`, then cancel the habit:\n${list(often)}` : "",
    notCarried.length > 0 ? `What didn't come with me:\n${list(notCarried.map(({ what, why }) => `${what}: ${why}`))}` : "",
  ].filter(Boolean).join("\n\n") + "\n"
}

/** Moves the home to v2, or finishes doing so. On one that is there already it only tries again for an A2A key that waited. */
export async function toV2(where: MoveHome, deps: MoveDeps): Promise<MoveRecord> {
  const places = placesOf(where)
  const save = (record: MoveRecord): MoveRecord => { writeJson(places.record, record); return record }
  const step = <T>(name: string, result: T): T => { deps.afterStep?.(name); return result }
  if (recordOf(places).state === "to-v1") await backToV1(where, deps)
  let record = recordOf(places)
  if (record.state === "v2") {
    if (!record.a2aKeyWaits) return record
    const { a2aKeyWaits: _waited, ...rest } = record
    const a2aKeyWaits = await setUpA2A(places, where.agent, deps)
    return save({ ...rest, ...(a2aKeyWaits ? { a2aKeyWaits } : {}) })
  }
  if (record.state === "v1") {
    putBackupAside(places, deps.now())
    record = save({ state: "to-v2", at: deps.now().toISOString() })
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
  if (left.length > 0 || often.length > 0) writeTask(places, "after-the-move", "You moved to a new engine", "You run on a new engine now. Read `desk/_record/notes/moved-to-the-new-engine.md`: it says what came with you, what didn't, and what looks too often. Settle what you can by yourself. Tell your owner only what needs them, in one short message, or `rest`.", now, now)
  step("waits", null)
  left.push(...step("sync", setUpSync(places, deps)))
  const quarantined = step("arc", importArc(places, deps))
  const a2aKeyWaits = step("a2a", await setUpA2A(places, where.agent, deps))
  left.push(...quarantined)
  step("note", writeText(places.movedNote, movedNote(at, waits, often, left)))
  emitNervesEvent({ component: "daemon", event: "daemon.butler_moved_to_v2", message: "moved the Butler's home to the v2 engine", meta: { waits: waits.length, people: people.length, messages, notCarried: left.length } })
  return save({ state: "v2", at, backup: places.before, leftOut: LEFT_OUT, waits, people: people.length, agents: peers.listed, messages, notCarried: left, ...(a2aKeyWaits ? { a2aKeyWaits } : {}) })
}

const CLOSED = /fulfilled|kept|cancel|moot|lapsed|done|returned|released|let_go|closed|dropped/u
const isClosed = (promise: Json): boolean => Boolean(promise.closedAt || promise.fulfilledAt) || CLOSED.test(textOf(promise.status))
const promiseText = (promise: Json): string => oneLine(promise.content) || oneLine(promise.delegatedContent) || oneLine(promise.title) || JSON.stringify(promise)

/** Writes down what v1 can't read from v2's store: promises made or kept there, and what was said. Kept when run again, since the store may be gone by then. */
function keepFromV2(places: MovePlaces, since: string, on: string): void {
  if (!fs.existsSync(places.database)) return
  const { people } = readPeople(places.bundle)
  const earlier: FromV2 = readJson(places.fromV2)
  const said: Record<string, Said[]> = { ...earlier.said }
  for (const person of people) for (const chat of person.telegram) said[chat] = together(said[chat] ?? [], saidOnV2(places.bundle, chat, since))
  const cares = path.join(places.bundle, "cares.md")
  const lines: string[] = []
  const closed: string[] = []
  try {
    const database = openDatabase(places.database, { fileMustExist: true })
    try {
      const rows = database.prepare("SELECT id, lane, body FROM obligations ORDER BY id").all() as { id: string; lane: string; body: string }[]
      for (const { id, lane, body } of rows) {
        const promise = objectOf(JSON.parse(body))
        const old = fs.existsSync(path.join(places.before, "arc", "obligations", ...(lane === "inner" ? ["inner"] : []), `${id}.json`))
        if (isClosed(promise)) { if (old && lane === "outward") closed.push(id) } else if (!old) lines.push(promiseText(promise))
      }
    } finally { database.close() }
  } catch (error) { lines.push(`(The new engine's own store couldn't be read: ${oneLine((error as Error).message)}. A copy of it is in ~/.ouro-cli/v2.)`) }
  writeJson(places.fromV2, { said, closed })
  writeText(path.join(places.notes, `from-the-new-engine-${on.slice(0, 10)}.md`), [
    `# What I took on while I ran on the new engine, until ${on}`,
    "I run on my old engine again. It doesn't know these by itself.",
    `Promises I made there and haven't kept yet:\n${lines.length > 0 ? lines.map((line) => `- ${line}`).join("\n") : "- none"}`,
    fs.existsSync(cares) ? `What I care about, as I had it in \`cares.md\`:\n\n${fs.readFileSync(cares, "utf8").trim()}` : "",
    "What was said on Telegram meanwhile is in `telegram-history/`.",
  ].filter(Boolean).join("\n\n") + "\n")
}

/** Gives v1 its own records back, and closes there what he kept on v2, so he doesn't do it twice. */
function restoreArc(places: MovePlaces, now: string): void {
  const saved = path.join(places.before, "arc")
  const arc = path.join(places.bundle, "arc")
  if (!fs.existsSync(saved)) return
  const partial = path.join(places.bundle, ".arc.tmp-move")
  fs.rmSync(partial, { recursive: true, force: true })
  fs.cpSync(saved, partial, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true })
  for (const id of (readJson(places.fromV2) as FromV2).closed ?? []) {
    const file = path.join(partial, "obligations", `${id}.json`)
    writeJson(file, { ...readJson(file), status: "fulfilled", fulfilledAt: now, updatedAt: now, latestNote: "Settled while I ran on the new engine." })
  }
  fs.rmSync(arc, { recursive: true, force: true })
  fs.renameSync(partial, arc)
}

/** The marks v1 takes for v2's. The version in the file is v2's own by now, and v1 checks it and that nobody else can read the file, which v2 doesn't keep. */
function restoreMeta(places: MovePlaces): void {
  const file = path.join(places.bundle, "bundle-meta.json")
  const saved = path.join(places.before, "bundle-meta.json")
  if (fs.existsSync(saved)) writeText(file, fs.readFileSync(saved, "utf8"))
  else {
    const { engine: _engine, previousEngine: _previous, migrations: _migrations, ...rest } = readJson(file)
    writeJson(file, rest)
  }
  fs.chmodSync(file, 0o600)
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
  const now = deps.now()
  // The move began here, so everything said later was said on v2. Kept through a way back that is cut off.
  const since = found.at ?? new Date(0).toISOString()
  save({ state: "to-v1", at: since })
  step("record", undefined)
  step("keep", keepFromV2(places, since, now.toISOString()))
  returnWaits(places, now)
  step("waits", restoreHealthHabit(places))
  const { people } = readPeople(places.bundle)
  step("people", withdraw(people))
  const before = fs.existsSync(path.join(places.before, "agent.json")) ? readJson(path.join(places.before, "agent.json")) : null
  step("settings", writeJson(places.agentJson, settingsForV1(readOwnJson(places.agentJson), before)))
  step("arc", restoreArc(places, now.toISOString()))
  step("sync", undoSync(places, deps))
  fs.rmSync(places.chatNotes, { recursive: true, force: true })
  fs.rmSync(places.movedNote, { force: true })
  const { said = {} }: FromV2 = readJson(places.fromV2)
  for (const person of people) writeChatNotes(places, person, person.telegram.flatMap((chat) => said[chat] ?? []))
  step("chat", undefined)
  // v1 has the key in his vault. A copy left here would be an old one if he is given a new key.
  step("a2a", fs.rmSync(places.a2aKeys, { recursive: true, force: true }))
  step("meta", restoreMeta(places))
  step("store", putStoreAside(places, path.join(places.kept, `store-${stamp(now)}`)))
  step("backup", putBackupAside(places, now))
  emitNervesEvent({ component: "daemon", event: "daemon.butler_moved_back_to_v1", message: "moved the Butler's home back to the v1 engine", meta: { people: people.length } })
  return save({ state: "v1", at: now.toISOString() })
}

/** Where the home stands. It changes nothing. */
export function moveStatus(where: MoveHome): MoveRecord & { looksLikeV2: boolean } {
  const places = placesOf(where)
  return { ...recordOf(places), looksLikeV2: looksLikeV2(places) }
}

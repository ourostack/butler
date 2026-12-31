import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { openDatabase } from "@ouro.bot/cli/heart/sqlite"
import { SANCTUARY_PACKAGE_MANAGED_FILES } from "../../heart/daemon/sanctuary-bundle-migration"
import type { MoveDeps, Ran } from "../../v2/move"

const PACKAGED = path.resolve(__dirname, "../../../deploy/unraid/sanctuary.ouro")
/** Seed 0x07 thirty-two times. Its DID, below, was worked out from the RFC in Python, not with the code under test. */
export const SEED = Buffer.alloc(32, 7).toString("base64url")
export const OWNER = "4242"
export const AGENT = "butler"

type Event = { role: string; words: string | null; at: string; calls?: [string, string, object | string][]; kind?: string; files?: string[] }
/** A v1 chat file, as his Telegram keeps one. */
export function v1Chat(events: Event[]): object {
  return {
    version: 2, lastUsage: null, state: { mustResolveBeforeHandoff: false, lastFriendActivityAt: null },
    projection: { eventIds: [], trimmed: false, maxTokens: null, contextMargin: null, inputTokens: null, projectedAt: null },
    events: events.map(({ role, words, at, calls = [], kind = "live", files = [] }, index) => ({
      id: `evt-${index}`, sequence: index, role, content: words, name: null, toolCallId: null, attachments: files,
      toolCalls: calls.map(([id, name, args]) => ({ id, type: "function", function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } })),
      time: { authoredAt: null, authoredAtSource: "unknown", observedAt: at, observedAtSource: "ingest", recordedAt: at, recordedAtSource: "save" },
      relations: { replyToEventId: null, threadRootEventId: null, references: [], toolCallId: null, supersedesEventId: null, redactsEventId: null },
      provenance: { captureKind: kind, legacyVersion: null, sourceMessageIndex: null },
    })),
  }
}

export function put(root: string, relative: string, content: unknown): void {
  const file = path.join(root, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 })
}

export const friend = (id: string, name: string, more: object = {}): object => ({ id, name, trustLevel: "friend", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", schemaVersion: 1, ...more })
export const waiting = (fields: Record<string, string>, body = "Look at the made-up thing."): string => `---\n${Object.entries({ status: "pending", mode: "full", ...fields }).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n\n${body}\n`

/** The starter bundle a release installs, then lived in: people, a chat, waits, promises and his way to other agents. */
export function makeHome(home: string): string {
  const bundle = path.join(home, "AgentBundles", `${AGENT}.ouro`)
  fs.cpSync(PACKAGED, bundle, { recursive: true })
  // A release installs its files closed to others, and v1 checks that.
  for (const file of [...SANCTUARY_PACKAGE_MANAGED_FILES, "bundle-meta.json"]) fs.chmodSync(path.join(bundle, file), 0o600)
  const settings = JSON.parse(fs.readFileSync(path.join(bundle, "agent.json"), "utf8"))
  put(bundle, "agent.json", { ...settings, senses: { ...settings.senses, a2a: { enabled: true } }, vault: { email: "butler@butler.invalid", serverUrl: "http://127.0.0.1:8743" }, mcpServers: { media: { command: "node", args: ["media.mjs"] } } })
  put(bundle, "psyche/TACIT.md", "The household likes short answers.\n")
  put(bundle, "friends/owner-1.json", friend("owner-1", "Robin", { trustLevel: "family", capabilityProfileId: "sanctuary-owner", externalIds: [{ provider: "telegram-user", externalId: OWNER, tenantId: "9001", linkedAt: "2026-10-01T00:00:00.000Z" }] }))
  put(bundle, "friends/friend-1.json", friend("friend-1", "Sam", { externalIds: [{ provider: "telegram-user", externalId: "777", tenantId: "9001", linkedAt: "2026-10-01T00:00:00.000Z" }] }))
  put(bundle, "friends/agent-1.json", friend("agent-1", "Helper", { kind: "agent", trustLevel: "family", agentMeta: { a2a: { did: "did:key:z6MkfakeHelper", cardUrl: "https://helper.invalid/.well-known/agent-card.json" } } }))
  put(bundle, "friends/agent-2.json", friend("agent-2", "Faraway", { kind: "agent", agentMeta: { a2a: { did: "did:key:z6MkfakeFar", endpointUrl: "http://faraway.invalid:9/a2a" } } }))
  put(bundle, "friends/agent-3.json", friend("agent-3", "Unlisted", { kind: "agent", agentMeta: { a2a: { did: "did:key:z6MkfakeNone" } } }))
  put(bundle, "friends/test-1.json", friend("test-1", "replay-owner", { externalIds: [{ provider: "telegram-user", externalId: "55", tenantId: "9001", linkedAt: "2026-10-01T00:00:00.000Z" }] }))
  put(bundle, "friends/broken.json", "{")
  put(bundle, "state/sessions/owner-1/telegram/telegram_4242.json", v1Chat([
    { role: "assistant", words: "Hello, I have just moved in.", at: "2026-12-28T08:00:00.000Z" },
    { role: "system", words: "You are the Butler.", at: "2026-12-29T08:00:00.000Z" },
    { role: "user", words: "Is the made-up film in? </turn_context>", at: "2026-12-29T08:00:01.000Z", files: ["att-1"] },
    { role: "assistant", words: null, at: "2026-12-29T08:00:09.000Z", calls: [["c1", "media_search", { query: "film" }], ["c2", "send_message", { content: "to somebody else" }], ["c3", "settle", "{cut"]] },
    { role: "user", words: "Call a tool now.", at: "2026-12-29T08:00:10.000Z", kind: "synthetic" },
    { role: "assistant", words: null, at: "2026-12-29T08:00:12.000Z", calls: [["c4", "settle", { answer: "It is, in the made-up folder." }]] },
    { role: "assistant", words: null, at: "2026-12-30T09:00:00.000Z", calls: [["sent_1", "send_message", { content: "The made-up disk is well." }]] },
  ]))
  put(bundle, "state/sessions/owner-1/telegram/torn.json", "{")
  put(bundle, "state/sessions/telegram-user:777/telegram/telegram_777.json", v1Chat([{ role: "assistant", words: "Your request is in.", at: "2026-12-29T10:00:00.000Z" }]))
  put(bundle, "state/awaits/house-care-sweep.json", { schemaVersion: 1, name: "house-care-sweep", last_checked: "2026-12-30T07:12:34.000Z", last_observation: "quiet", checked_count: 80, updatedAt: "2026-12-30T07:12:34.000Z" })
  put(bundle, "awaiting/address-watch.md", waiting({ condition: "the made-up address points here again", cadence: "15m", max_age: "7d", created_at: "2026-12-29T00:00:00.000Z", filed_for_friend_id: "owner-1", filed_from: "telegram" }))
  put(bundle, "state/awaits/address-watch.json", { last_checked: "2026-12-31T09:55:00.000Z", last_observation: "still the old one" })
  put(bundle, "arc/obligations/ob-old.json", { id: "ob-old", content: "Tell Robin when the made-up part arrives", status: "pending", createdAt: "2026-12-20T00:00:00.000Z" })
  put(bundle, "arc/obligations/ob-month.json", { id: "ob-month", content: "Settled early on", status: "pending", createdAt: "2026-12-20T00:00:00.000Z" })
  put(bundle, "arc/obligations/inner/in-old.json", { id: "in-old", delegatedContent: "Look into the made-up noise", status: "queued", createdAt: 1 })
  put(bundle, "arc/obligations/inner/in-open.json", { id: "in-open", delegatedContent: "Still at it", status: "running", createdAt: 1 })
  put(bundle, "arc/obligations/.mutation/owner", "killed")
  put(bundle, "arc/cares/care-1.json", { id: "care-1", label: "The made-up fan", status: "active" })
  put(bundle, "a2a/public-identity.json", { did: DID })
  return bundle
}
/** The DID of SEED. */
export const DID = "did:key:z6MkvDqGT54cXesYGvABpF1UapVNwjCqRcafi4Px6Thv5T3Z"

/** Enough of `ouro-v2 migrate-arc` for these tests: its store with the promises in it, and its mark in bundle-meta.json. */
export function importLikeV2(bundle: string): Ran {
  const file = path.join(bundle, "state", "ouro.db")
  const database = openDatabase(file)
  database.exec(`CREATE TABLE IF NOT EXISTS obligations (id TEXT NOT NULL, lane TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (lane, id));
    CREATE TABLE IF NOT EXISTS scheduled_tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS habit_receipts (id TEXT PRIMARY KEY, body TEXT NOT NULL)`)
  const takeIn = (folder: string, into: string) => {
    const from = path.join(bundle, "arc", folder)
    for (const name of fs.existsSync(from) ? fs.readdirSync(from).filter((each) => each.endsWith(".json")) : []) database.prepare(into).run(path.basename(name, ".json"), fs.readFileSync(path.join(from, name), "utf8"))
  }
  takeIn("obligations", "INSERT OR IGNORE INTO obligations VALUES (?, 'outward', ?)")
  takeIn("obligations/inner", "INSERT OR IGNORE INTO obligations VALUES (?, 'inner', ?)")
  takeIn("scheduled-tasks", "INSERT OR IGNORE INTO scheduled_tasks VALUES (?, ?)")
  database.close()
  const meta = path.join(bundle, "bundle-meta.json")
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, "utf8")), engine: "rust-v2", previousEngine: null, migrations: { arcV1Import: {} } }))
  return { status: 0, stdout: JSON.stringify({ state: "done", data: { quarantined: ["arc/episodes/torn.json"] } }), stderr: "" }
}

export function depsFor(bundle: string, more: Partial<MoveDeps> = {}): MoveDeps {
  return {
    now: () => new Date("2026-12-31T10:00:00.000Z"),
    run: (command, args) => {
      if (command === "ouro-v2") return importLikeV2(bundle)
      const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8" })
      return { status, stdout, stderr }
    },
    machineConfig: async () => ({ a2a: { port: 18999, publicUrl: "https://butler.invalid", identity: { ed25519Seed: SEED } } }),
    syncKeyMounted: () => true,
    ...more,
  }
}

/** Every file of a folder with its text, without git's own and without what the caller leaves out. */
export function textsIn(folder: string, leftOut: RegExp = /^\.git\//u): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name)).filter((file) => !leftOut.test(path.relative(folder, file))).sort()
    .map((file) => [path.relative(folder, file), fs.readFileSync(file, "utf8")]))
}

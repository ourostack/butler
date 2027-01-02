import { createHash, createPrivateKey, createPublicKey } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { filesIn, isObject, listOf, objectOf, oneLine, readJson, textOf, writeJson, type Json, type MovePlaces } from "./move-home"

export interface Person { file: string; record: Json; name: string; telegram: string[] }
export interface NotCarried { what: string; why: string }

const telegramIds = (record: Json): Json[] => listOf(record.externalIds).filter((id) => id.provider === "telegram-user" || id.provider === "telegram")
/** Left by the release tests, so nobody the Butler knows. */
const isTestLeftover = (record: Json): boolean => textOf(record.name).startsWith("replay-")
/** Marks the owner for v2, which takes its owner to be the one family human with an id on this machine (`could_own` in friends.rs). */
const OWNER_HERE = { provider: "local", externalId: "house-owner" }

/** Everyone in friends/, without what the release tests left. A record that can't be read is named, and vouches for nobody. */
export function readPeople(bundle: string): { people: Person[]; unread: NotCarried[] } {
  const people: Person[] = []
  const unread: NotCarried[] = []
  for (const file of filesIn(path.join(bundle, "friends"), ".json")) {
    const record = readJson(file)
    if (!textOf(record.id)) unread.push({ what: `friends/${path.basename(file)}`, why: "it is not a friend record that can be read" })
    else if (!isTestLeftover(record)) people.push({ file, record, name: oneLine(record.name) || textOf(record.id), telegram: [...new Set(telegramIds(record).map((id) => textOf(id.externalId)))] })
  }
  return { people, unread }
}

export const isOwner = ({ record }: Person): boolean => record.capabilityProfileId === "sanctuary-owner" && record.trustLevel === "family"

/**
 * v1 ties a Telegram id to the bot that saw it (`tenantId`), and v2's Telegram gives none, so v2 would take the owner for a
 * stranger (`ExternalId::matches` in friends.rs). The same id without the bot is one both engines accept.
 */
export function introduceTo(people: Person[], linkedAt: string): void {
  for (const person of people) {
    const ids = listOf(person.record.externalIds)
    const add = (id: Json) => { if (!ids.some((known) => known.provider === id.provider && known.externalId === id.externalId && !known.tenantId)) ids.push({ ...id, linkedAt }) }
    for (const externalId of person.telegram) add({ provider: "telegram-user", externalId })
    const did = textOf(a2aOf(person.record).did)
    if (did) add({ provider: "a2a-agent", externalId: did })
    if (isOwner(person)) add(OWNER_HERE)
    writeJson(person.file, { ...person.record, ...(isOwner(person) ? { kind: "human" } : {}), externalIds: ids })
  }
}

/** Takes away what `introduceTo` added, and leaves the rest, which he may have changed since. */
export function withdraw(people: Person[]): void {
  for (const { file, record } of people) {
    const ids = listOf(record.externalIds)
    const added = (id: Json) => (id.provider === OWNER_HERE.provider && id.externalId === OWNER_HERE.externalId)
      || (id.provider === "telegram-user" && !id.tenantId && ids.some((known) => known.externalId === id.externalId && known.provider === id.provider && known.tenantId))
    writeJson(file, { ...record, externalIds: ids.filter((id) => !added(id)) })
  }
}

const a2aOf = (record: Json): Json => objectOf(objectOf(record.agentMeta).a2a)

/** sense-a2a refuses its whole peers file over one address it can't use: https, or http on this machine (check_url in peers.rs). */
function reachable(address: string): boolean {
  if (!URL.canParse(address)) return false
  const { protocol, hostname } = new URL(address)
  return protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(hostname))
}

/** Lists the agents he knows where v2 looks for whom it can write to. An agent v2 could not write to is named, and can still write to him. */
export function listPeers(places: MovePlaces, people: Person[]): { listed: number; notCarried: NotCarried[] } {
  const file = path.join(places.bundle, "state", "senses", "a2a", "peers.json")
  const known = readJson(file)
  const peers = listOf(known.peers)
  const notCarried: NotCarried[] = []
  for (const { record, name } of people) {
    const { did, endpointUrl, cardUrl } = a2aOf(record)
    if (record.kind !== "agent" || !textOf(did) || peers.some((peer) => peer.did === did)) continue
    const card = textOf(cardUrl)
    // Every ouro agent answers at /a2a beside its card unless its record says otherwise.
    const url = textOf(endpointUrl) || (URL.canParse(card) ? new URL("/a2a", card).toString() : "")
    if (reachable(url)) peers.push({ did, name, url })
    else notCarried.push({ what: `writing to ${name}`, why: url ? `its address is ${url}, and the new engine writes to other machines only over https` : "its record has no address" })
  }
  if (peers.length > 0) writeJson(file, { ...known, peers })
  return { listed: peers.length, notCarried }
}

/** v1's port when none is set: from the first name his agent card had (defaultA2APort in src/a2a/config.ts). */
const DEFAULT_A2A_PORT = 18920 + (createHash("sha256").update("sanctuary").digest()[0]! % 60)

/** Where he listens for other agents, from this machine's part of his vault. Empty when that has nothing to say. */
export function a2aAddress(config: Json): { listen: string; publicUrl?: string } {
  const { host, port, publicUrl } = objectOf(config.a2a)
  return { listen: `${textOf(host) || "127.0.0.1"}:${Number(port) || DEFAULT_A2A_PORT}`, ...(textOf(publicUrl) ? { publicUrl: textOf(publicUrl) } : {}) }
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
/** What wraps a raw Ed25519 seed into a PKCS#8 key (RFC 8410). */
const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex")

/** The did:key a seed makes: `z`, then base58 of 0xed01 and the public key. */
export function didOfSeed(seed: Buffer): string {
  const { x } = createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" })).export({ format: "jwk" })
  let rest = BigInt(`0xed01${Buffer.from(x!, "base64url").toString("hex")}`)
  let encoded = ""
  for (; rest > 0n; rest /= 58n) encoded = BASE58[Number(rest % 58n)] + encoded
  return `did:key:z${encoded}`
}

/**
 * Puts his A2A key where sense-a2a finds it with no keychain, so other agents still know him. Answers why not, without the key.
 * sense-a2a encrypts the file to the machine when it can, and keeps its own copy in his vault.
 */
export function keepA2AKey(places: MovePlaces, agent: string, config: Json): string | null {
  if (["json", "sealed"].some((ending) => fs.existsSync(path.join(places.a2aKeys, `${agent}.${ending}`)))) return null
  const stored = textOf(objectOf(objectOf(config.a2a).identity).ed25519Seed)
  if (!stored) return "his vault has no A2A key for this machine"
  const seed = Buffer.from(stored, "base64url")
  if (seed.length !== 32) return "the A2A key in his vault is damaged"
  const did = didOfSeed(seed)
  const published = textOf(readJson(path.join(places.bundle, "a2a", "public-identity.json")).did)
  if (published && published !== did) return `the A2A key in his vault makes ${did}, but other agents know him as ${published}`
  fs.mkdirSync(places.a2aKeys, { recursive: true, mode: 0o700 })
  fs.chmodSync(places.a2aKeys, 0o700)
  writeJson(path.join(places.a2aKeys, `${agent}.json`), { version: 1, did, seed: stored })
  return null
}

/** Whether his agent.json turns the way other agents reach him on. */
export const talksToAgents = (config: Json): boolean => {
  const a2a = objectOf(config.senses).a2a
  return a2a === true || (isObject(a2a) && a2a.enabled === true)
}

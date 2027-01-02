import * as fs from "node:fs"
import * as path from "node:path"
import { writeFileAtomicSync } from "@ouro.bot/cli/heart/atomic-file"

/** Whose files are moved: the home folder, and the name his bundle has in it. */
export interface MoveHome { home: string; agent: string }

export type Json = Record<string, unknown>
export const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)
export const objectOf = (value: unknown): Json => (isObject(value) ? value : {})
export const listOf = (value: unknown): Json[] => (Array.isArray(value) ? value.filter(isObject) : [])
export const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "")
/** On one line, as a note's or a habit's header needs it. */
export const oneLine = (value: unknown): string => textOf(value).replace(/\s+/gu, " ")
/** The time as v2 writes it, in whole seconds. */
export const isoSeconds = (date: Date): string => date.toISOString().replace(/\.\d+Z$/u, "Z")

/** The JSON object in `file`; empty when there is none or it can't be read. For files that are only looked at. */
export function readJson(file: string): Json {
  try { return objectOf(JSON.parse(fs.readFileSync(file, "utf8"))) } catch { return {} }
}

/** The JSON object in a file that will be written back. One that can't be read stops the move, so it is never replaced by an empty one. */
export function readOwnJson(file: string): Json {
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"))
  if (!isObject(value)) throw new Error(`${file} does not hold a JSON object. Correct it, then run this again.`)
  return value
}

/** Writes a file whole, with the mode it had, and only when that changes it. */
export function writeText(file: string, text: string): void {
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === text) return
  writeFileAtomicSync(file, text, { mode })
}
export const writeJson = (file: string, value: unknown): void => writeText(file, `${JSON.stringify(value, null, 2)}\n`)

/** The files in a folder whose names end this way, in name order; none when there is no folder. */
export function filesIn(folder: string, ending: string): string[] {
  if (!fs.existsSync(folder)) return []
  return fs.readdirSync(folder).filter((name) => name.endsWith(ending)).sort().map((name) => path.join(folder, name))
}

export function placesOf({ home, agent }: MoveHome) {
  const bundle = path.join(home, "AgentBundles", `${agent}.ouro`)
  const kept = path.join(home, ".ouro-cli", "v2")
  const notes = path.join(bundle, "desk", "_record", "notes")
  return {
    bundle,
    kept,
    notes,
    agentJson: path.join(bundle, "agent.json"),
    before: path.join(kept, "before"),
    record: path.join(kept, "move.json"),
    /** What was said and promised on v2, for the way back and for the next move. */
    fromV2: path.join(kept, "from-v2.json"),
    database: path.join(bundle, "state", "ouro.db"),
    /** Kept off GitHub by SANCTUARY_GIT_EXCLUDES, as his chats in state/ are. */
    chatNotes: path.join(notes, "telegram-history"),
    movedNote: path.join(notes, "moved-to-the-new-engine.md"),
    /** Where sense-a2a looks for a key that is not in a keychain (canonical_dir in engine/senses/sense-a2a/src/keystore.rs). */
    a2aKeys: path.join(home, ".ouro-cli", "a2a", "identities", `${agent}.identity`),
  }
}
export type MovePlaces = ReturnType<typeof placesOf>

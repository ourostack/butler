import * as path from "node:path"
import { objectOf, readJson, textOf } from "./move-home"

/** An agent the owner has named to hear his notices first, and what to do when it can't be reached. */
export interface NoticesTo { name: string; sense: "a2a"; conversation: string }

/**
 * Where notices nobody asked for go, from `senses.telegram.ownerNoticesTo` in agent.json: an owner with an agent of his own can have
 * it take them and pass on what he needs. v1 sent them there itself. On v2 he does the sending, so his instructions name the place.
 * Null when they go to the owner.
 */
export function noticesTo(bundle: string): NoticesTo | null {
  const peer = objectOf(objectOf(objectOf(readJson(path.join(bundle, "agent.json")).senses).telegram).ownerNoticesTo)
  const did = textOf(peer.did)
  return did ? { name: textOf(peer.name) || "the owner's own agent", sense: "a2a", conversation: did } : null
}

/** How he is told to send there, and what to do when it fails. */
export const sendThere = ({ name, sense, conversation }: NoticesTo, owner: string): string =>
  `${name} with \`send_message\` (sense \`${sense}\`, conversation \`${conversation}\`), who passes on what the owner needs. If that can't be delivered, ${owner} instead, and say first that ${name} can't be reached`

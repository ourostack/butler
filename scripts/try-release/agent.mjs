// A pretend agent he knows, as far as the trial needs one: it has a key and an address, takes each sealed message he sends, and says
// "got it" as an Ouroboros agent does. heard.cjs reads what it was sent.
import { generateKeyPairSync } from "node:crypto"

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
const { d: seed, x } = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" })
let rest = BigInt(`0xed01${Buffer.from(x, "base64url").toString("hex")}`), did = ""
for (; rest > 0n; rest /= 58n) did = BASE58[Number(rest % 58n)] + did

/** Its key, and every sealed message it was sent, oldest first. */
export const agent = { did: `did:key:z${did}`, seed, sent: [] }

/** Takes one JSON-RPC request and answers it. */
export function take({ id, params }) {
  for (const { data } of params?.message?.parts ?? []) if (data?.sealed) agent.sent.push({ v: data.v, sealed: data.sealed })
  return { jsonrpc: "2.0", id, result: { id, status: { state: "TASK_STATE_SUBMITTED" } } }
}

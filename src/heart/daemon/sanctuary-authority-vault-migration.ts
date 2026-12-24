import {
  refreshMachineRuntimeCredentialConfig, refreshRuntimeCredentialConfig,
  upsertMachineRuntimeCredentialConfig, upsertRuntimeCredentialConfig,
} from "@ouro.bot/cli/heart/runtime-credentials"
import * as fs from "node:fs"
import { emitNervesEvent } from "@ouro.bot/cli/nerves/runtime"
import { getAgentBundlesRoot } from "@ouro.bot/cli/heart/identity"
import { butlerOnDisk, type ButlerAgentName } from "../butler-agent"

interface TokenIdentity { token: string; botId: string; ownerUserId: string; ownerChatId: string }

function identity(value: unknown): TokenIdentity {
  const candidate = value as TokenIdentity | null
  if (!candidate || typeof candidate.token !== "string" || !/^[1-9][0-9]*:[A-Za-z0-9_-]{20,}$/u.test(candidate.token)
    || candidate.token.split(":")[0] !== candidate.botId || !/^[1-9][0-9]*$/u.test(candidate.ownerUserId)
    || candidate.ownerUserId !== candidate.ownerChatId) throw new Error("Sanctuary vault token identity is invalid")
  return candidate
}

/**
 * How long to wait before each new try when the vault answers "too many login requests". The vault counts logins per network
 * address, so every agent in the house shares one allowance, and a spent one comes back at about one login a minute. One refusal
 * at the wrong moment rolled back a good upgrade (0.2.0-alpha.9, 2026-12-24). Chosen by that fix's author the same day: each wait
 * is just over a minute, and five of them is a guess at how long a busy spell lasts, so raise it if refusals outlast them.
 */
export const VAULT_BUSY_WAITS_MS = [65_000, 65_000, 65_000, 65_000, 65_000] as const

type Pause = (ms: number) => Promise<void>
/* v8 ignore next -- the real clock; tests pass their own pause @preserve */
const pauseFor: Pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** One vault item, waiting out a login limit. Any other failure, and a limit that outlasts the waits, throws at once. */
async function readOwner(read: () => ReturnType<typeof refreshRuntimeCredentialConfig>, pause: Pause): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await read()
    if (result.ok) return result.config
    if (result.reason === "missing") return {}
    const busy = /\b429\b|too many (?:login )?requests/iu.test(result.error)
    if (!busy) throw new Error("Sanctuary vault owner is unavailable")
    const waitMs = VAULT_BUSY_WAITS_MS[attempt]
    if (waitMs === undefined) throw Object.assign(new Error("Sanctuary vault is refusing logins: too many login requests"), { code: "vault-busy" })
    emitNervesEvent({ level: "warn", component: "daemon", event: "daemon.sanctuary_vault_busy", message: "the vault is refusing logins for now; waiting to try again", meta: { attempt: attempt + 1, waitMs } })
    await pause(waitMs)
  }
}

async function readOwners(agent: ButlerAgentName, pause: Pause): Promise<Record<string, unknown>[]> {
  // The second argument is the machine id, which stays "sanctuary" through the rename.
  return [
    await readOwner(() => refreshRuntimeCredentialConfig(agent), pause),
    await readOwner(() => refreshMachineRuntimeCredentialConfig(agent, "sanctuary"), pause),
  ]
}

function absent(owners: Record<string, unknown>[]): { tokenAbsent: true } {
  if (owners.some((owner) => Object.hasOwn(owner, "telegramBotToken"))) throw new Error("Sanctuary resident token residue")
  return { tokenAbsent: true }
}

// Invoked only by the fixed root migration process, never by the resident daemon.
// Snapshot output travels through a private pipe to the root transaction, not logs.
/** `agent` defaults to the Butler whose bundle the vault container mounts, and to its name from before the rename. */
export async function migrateSanctuaryAuthorityVault(operation: string, input?: unknown, agent: ButlerAgentName = butlerOnDisk(getAgentBundlesRoot(), fs.existsSync) ?? "sanctuary", pause: Pause = pauseFor): Promise<unknown> {
  if (process.getuid!() !== 0 || process.getgid!() !== 0) throw new Error("Sanctuary vault migration requires root")
  if (!["snapshot", "presence", "absent", "remove", "restore"].includes(operation)) throw new Error("Sanctuary vault migration operation is invalid")
  emitNervesEvent({ component: "daemon", event: "daemon.sanctuary_vault_handoff_requested", message: "Sanctuary vault handoff requested", meta: { operation } })
  const supplied = operation === "restore" ? identity(input) : null
  const owners = await readOwners(agent, pause)
  if (operation === "presence") return { tokenPresent: owners.some((owner) => Object.hasOwn(owner, "telegramBotToken")) }
  if (operation === "absent") return absent(owners)
  if (operation === "snapshot") {
    const merged = Object.assign({}, ...owners)
    const selected = identity({ token: merged.telegramBotToken, botId: String(merged.telegramBotToken).split(":")[0], ownerUserId: merged.telegramAuthorizedUserId, ownerChatId: merged.telegramAuthorizedChatId })
    for (const owner of owners) {
      for (const [field, expected] of [["telegramBotToken", selected.token], ["telegramAuthorizedUserId", selected.ownerUserId], ["telegramAuthorizedChatId", selected.ownerChatId]]) {
        if (Object.hasOwn(owner, field!) && owner[field!] !== expected) throw new Error("Sanctuary vault owner identity disagrees")
      }
    }
    return selected
  }
  const next = owners.map((owner) => {
    const copy = { ...owner }
    delete copy.telegramBotToken
    return copy
  })
  if (supplied) {
    next[0]!.telegramBotToken = supplied.token
    next[0]!.telegramAuthorizedUserId = supplied.ownerUserId
    next[0]!.telegramAuthorizedChatId = supplied.ownerChatId
  }
  // Full replacement is intentional here: merge cannot remove a credential.
  // Each replacement starts from a fresh read of its own canonical owner.
  await upsertRuntimeCredentialConfig(agent, next[0]!)
  await upsertMachineRuntimeCredentialConfig(agent, "sanctuary", next[1]!)
  const readback = await readOwners(agent, pause)
  if (!supplied) return absent(readback)
  absent([readback[1]!])
  if (readback[0]!.telegramBotToken !== supplied.token || readback[0]!.telegramAuthorizedUserId !== supplied.ownerUserId
    || readback[0]!.telegramAuthorizedChatId !== supplied.ownerChatId) throw new Error("Sanctuary vault token restoration readback failed")
  return { restored: true }
}

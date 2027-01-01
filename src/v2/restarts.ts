import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { inspectRoutineActionGrant, type RoutineActionGrantDecision, type RoutineActionRequester } from "../heart/steward-policy"
import { BUTLER_RELATIONSHIPS } from "../products/butler"
import { withCardCode } from "../repertoire/tools-unraid"
import type { House } from "./house"
import type { McpCall } from "./mcp-stdio"

export const RESTART = "unraid_restart_container"
export const RESTART_WITH_APPROVAL = "unraid_restart_container_with_approval"

const answer = (result: unknown): string => JSON.stringify(withCardCode(result))
const refuse = (code: string, message: string): string => answer({ ok: false, error: { code, message, degraded: true } })
const ASK = `If it still needs a restart, the owner has to say yes: ${RESTART_WITH_APPROVAL}, in a job handed off from their chat, asks them.`

/**
 * Does what one request asked for once, however often the engine works on that request again: the second time it gets the
 * first one's result, or hears that how it ended isn't known. A restart is rare and its note is small, so they are kept.
 */
export async function once(agentRoot: string, key: string | null, act: () => Promise<string>): Promise<string> {
  if (key === null) return act()
  const folder = path.join(agentRoot, "state", "house-tools")
  const file = path.join(folder, `${createHash("sha256").update(key).digest("hex")}.json`)
  fs.mkdirSync(folder, { recursive: true })
  try {
    fs.writeFileSync(file, JSON.stringify({ startedAt: new Date().toISOString() }), { flag: "wx", mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    const { result } = JSON.parse(fs.readFileSync(file, "utf8")) as { result?: string }
    return result ?? refuse("ambiguous", "This same request already started a restart, and how that ended isn't known. It wasn't repeated. Call unraid_list_containers and tell the owner what it shows now.")
  }
  const result = await act()
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ result }), { mode: 0o600 })
  fs.renameSync(`${file}.tmp`, file)
  return result
}

interface Listed { ok: boolean; data: { containers: { id: string; name: string; state: string }[] } }

/**
 * Restarts one container under the owner's standing permission or, when `approved`, on the yes the engine got for this call.
 * v1's own restart does the rest: it checks the container and the policy again right before, watches it come back, and never
 * repeats a restart whose effect it can't tell.
 */
export async function restartContainer(house: House, call: McpCall, approved: boolean): Promise<string> {
  const { agentRoot } = house
  const container = String(call.args.container)
  const runtime = await house.readyToRestart()
  return once(agentRoot, call.key, async () => {
    const listed = await runtime.listContainers() as Listed
    if (!listed.ok) return answer(listed)
    const [found, another] = listed.data.containers.filter(({ name }) => name === container)
    if (!found || another) return refuse("not_found", `Nothing was restarted: ${found ? "more than one container" : "no container"} is called '${container}'.`)

    const byOwner = approved || call.turn?.owner === true
    // As on v1: by himself he only starts what has stopped, and never interrupts what runs.
    if (!byOwner && found.state !== "exited") return refuse("routine_action_denied", `Nothing was restarted. A standing permission lets you start a stopped app again by yourself, and '${container}' is ${found.state}. ${ASK}`)

    const requestId = call.key ?? randomUUID()
    const authorize = async () => {
      const { friendId, relationship } = await house.authority(requestId, byOwner ? "by the owner" : "by himself")
      return { friendId, ...relationship.authorizeTool(RESTART) as { allowed: true; receiptId: string; profileVersion: number } | { allowed: false; reason: string } }
    }
    const authority = await authorize()
    if (!authority.allowed) return refuse("routine_action_denied", `Nothing was restarted: ${authority.reason}.`)

    const session = call.turn?.session ?? "not said by the engine"
    const { friendId } = authority
    const requester: RoutineActionRequester = byOwner
      ? { kind: "owner", friendId, profileId: BUTLER_RELATIONSHIPS.owner, requestId, sessionEventId: `v2:${requestId}`, origin: { friendId, channel: "telegram", key: session } }
      : { kind: "house_turn", friendId, profileId: BUTLER_RELATIONSHIPS.event, session }
    const key = `unraid.restart:${container}`
    const inspect = () => inspectRoutineActionGrant(agentRoot, { key, action: "unraid.container.restart", target: container, requester, authorizationVersion: authority.profileVersion })
    const grant = inspect()

    if (approved) {
      // The owner's yes stands in for a permission that is missing or ran out, not for a policy that keeps the app off.
      const against = (decision: RoutineActionGrantDecision) => (decision.allowed || decision.approvalFallback ? null : decision.reason)
      const reason = against(grant)
      if (reason) return refuse("routine_action_denied", `Nothing was restarted, because the standing policy rules it out: ${reason}. The owner can change that; steward_policy_manage reads and changes it.`)
      return answer(await runtime.restartContainer({ container }, {
        approval: {
          target: { id: found.id, name: found.name },
          reauthorize: async () => {
            const now = await authorize()
            const changed = now.allowed ? against(inspect()) : now.reason
            return changed ? { allowed: false, reason: changed } : { allowed: true }
          },
        },
      }))
    }
    if (!grant.allowed) return refuse("routine_action_denied", `Nothing was restarted: ${grant.reason}. ${grant.approvalFallback ? ASK : "The owner can change that; steward_policy_manage reads and changes it."}`)
    return answer(await runtime.restartContainer({ container }, {
      routine: {
        key, requester, reauthorize: authorize,
        expectedPolicyVersion: grant.policyVersion, expectedDesiredStateVersion: grant.desiredStateVersion, expectedGrantVersion: grant.grantVersion,
      },
    }))
  })
}

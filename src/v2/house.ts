import * as path from "node:path"
import { FileFriendStore, type FriendRecord } from "@ouro.bot/cli/extension/friends"
import { getAgentRoot } from "@ouro.bot/cli/heart/identity"
import { loadOrCreateMachineIdentity } from "@ouro.bot/cli/heart/machine-identity"
import { readMachineRuntimeCredentialConfig, refreshMachineRuntimeCredentialConfig } from "@ouro.bot/cli/heart/runtime-credentials"
import { createRelationshipAuthorizationEvaluator, loadRelationshipCapabilityRegistry, type RelationshipAuthorizationEvaluator } from "@ouro.bot/cli/repertoire/relationship-authorization"
import { withCode } from "@ouro.bot/cli/repertoire/tool-error-code"
import { BUTLER_RELATIONSHIPS } from "../products/butler"
import { butlerPackageRoot } from "../products/butler-package"
import type { SanctuaryHouseRuntime } from "../repertoire/sanctuary-tool-context"
import { createSanctuaryToolContext } from "../senses/sanctuary-runtime"

/** What his tools need of the house on the v2 engine, where no v1 daemon reads the vault or the friend records for them. */
export interface House {
  readonly agentName: string
  readonly agentRoot: string
  /** The house through his keys. While the vault can't be read this throws with what to do, and the next call tries the vault again. */
  sanctuary(): Promise<SanctuaryHouseRuntime>
  /** {@link sanctuary}, once restarts that were in flight when he last stopped are settled, so their receipts don't hold up new ones. */
  readyToRestart(): Promise<SanctuaryHouseRuntime>
  /** The house refused his key, so the next call reads the vault again: it may have been replaced since. */
  keyRefused(): void
  owner(): Promise<FriendRecord>
  /** What the owner's relationship allows for this request, narrowed to what one of the Butler's own turns may do unless the owner asked. */
  authority(requestId: string, asked: "by the owner" | "by himself"): Promise<{ friendId: string; relationship: RelationshipAuthorizationEvaluator }>
}

export function createHouse(agentName: string): House {
  const agentRoot = getAgentRoot(agentName)
  let reading: Promise<void> | null = null
  let settling: Promise<unknown> | null = null
  let refused = false

  const readVault = async (): Promise<void> => {
    const { machineId } = loadOrCreateMachineIdentity()
    const read = await refreshMachineRuntimeCredentialConfig(agentName, machineId, { preserveCachedOnFailure: true })
    refused = false
    if (!read.ok) throw new Error(withCode(`Your keys to the house couldn't be read from your vault, so this did nothing. The house itself may be fine. Call it again in a minute, since each call tries the vault again. If it keeps failing, tell the owner what the vault said:\n${read.error}`, "vault-unavailable"))
  }
  const sanctuary = async (): Promise<SanctuaryHouseRuntime> => {
    // One read of the vault serves every call that waits for it.
    if (refused || !readMachineRuntimeCredentialConfig(agentName).ok) await (reading ??= readVault().finally(() => { reading = null }))
    return createSanctuaryToolContext(agentName).sanctuary!
  }
  const owner = async (): Promise<FriendRecord> => {
    const owners = (await new FileFriendStore(path.join(agentRoot, "friends")).listAll()).filter((friend) => friend.capabilityProfileId === BUTLER_RELATIONSHIPS.owner)
    if (owners.length !== 1) throw new Error(withCode(`Your friend records name ${owners.length} owners (capabilityProfileId ${BUTLER_RELATIONSHIPS.owner}), and this needs exactly one. Nothing was changed. Report it with report_failure.`, "owner-unknown"))
    return owners[0]!
  }
  return {
    agentName, agentRoot, sanctuary, owner,
    keyRefused: () => { refused = true },
    readyToRestart: async () => {
      const runtime = await sanctuary()
      await (settling ??= runtime.recoverRoutineActions!().catch((error: unknown) => { settling = null; throw error }))
      return runtime
    },
    authority: async (requestId, asked) => {
      const friend = await owner()
      return {
        friendId: friend.id,
        relationship: createRelationshipAuthorizationEvaluator({
          friend,
          // The release's own copy: the bundle's belongs to the v1 engine.
          registry: loadRelationshipCapabilityRegistry(path.join(butlerPackageRoot(), "deploy/unraid/sanctuary.ouro")),
          ...(asked === "by himself" ? { profileId: BUTLER_RELATIONSHIPS.event } : {}),
          requestId, requestPhase: "inbound", sessionEventId: `v2:${requestId}`,
        }),
      }
    },
  }
}

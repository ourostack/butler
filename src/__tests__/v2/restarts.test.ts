import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UnraidRestartExecution } from "../../repertoire/unraid-restart"
import type { House } from "../../v2/house"
import type { McpCall } from "../../v2/mcp-stdio"
import { once, restartContainer } from "../../v2/restarts"

/** What only a house that changes midway shows. tools-server.test.ts restarts through his real code. */
let root: string
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "restarts-")) })
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

const call = (container = "shelf"): McpCall => ({ name: "", args: { container }, key: null, turn: null, signal: new AbortController().signal, progress: vi.fn() })
function house(over: { listed?: unknown; allowed?: () => object } = {}) {
  const restart = vi.fn(async (_args: unknown, execution: UnraidRestartExecution) => ({ ok: true, data: await execution.approval!.reauthorize() }))
  const runtime = { listContainers: async () => over.listed ?? { ok: true, data: { containers: [{ id: "s:shelf", name: "shelf", state: "running" }, { id: "s:1", name: "twin", state: "exited" }, { id: "s:2", name: "twin", state: "exited" }] } }, restartContainer: restart }
  const authorizeTool = over.allowed ?? (() => ({ allowed: true, receiptId: "r", profileVersion: 1 }))
  return { restart, house: { agentRoot: root, readyToRestart: async () => runtime, authority: async () => ({ friendId: "rowan", relationship: { authorizeTool } }) } as unknown as House }
}

describe("restarting a container on v2", () => {
  it("restarts nothing when the list can't be read, or the name fits none or several", async () => {
    const failed = house({ listed: { ok: false, error: { code: "timeout", message: "too slow", degraded: true } } })
    expect(await restartContainer(failed.house, call(), true)).toContain("too slow (code: timeout)")
    const { restart, house: fine } = house()
    expect(await restartContainer(fine, call("attic"), true)).toContain("no container is called 'attic'")
    expect(await restartContainer(fine, call("twin"), true)).toContain("more than one container is called 'twin'")
    expect(restart).not.toHaveBeenCalled()
  })

  it("asks again right before an approved restart whether the owner may still have it", async () => {
    const allowed = { allowed: true, receiptId: "r", profileVersion: 1 }
    const steady = house()
    expect(JSON.parse(await restartContainer(steady.house, call(), true))).toEqual({ ok: true, data: { allowed: true } })
    const answers = [allowed, { allowed: false, reason: "relationship admission is not active" }]
    const changing = house({ allowed: () => answers.shift()! })
    expect(JSON.parse(await restartContainer(changing.house, call(), true))).toEqual({ ok: true, data: { allowed: false, reason: "relationship admission is not active" } })
    const never = house({ allowed: () => ({ allowed: false, reason: "relationship admission is not active" }) })
    expect(await restartContainer(never.house, call(), true)).toContain("Nothing was restarted: relationship admission is not active.")
    expect(never.restart).not.toHaveBeenCalled()
  })

  it("does one request once, and says so when how it ended was never written down", async () => {
    const act = vi.fn(async () => "restarted")
    expect(await once(root, "k", act)).toBe("restarted")
    expect(await once(root, "k", act)).toBe("restarted")
    expect(act).toHaveBeenCalledTimes(1)
    await expect(once(root, "cut", async () => { throw new Error("cut off") })).rejects.toThrow("cut off")
    expect(await once(root, "cut", act)).toContain("how that ended isn't known. It wasn't repeated.")
    expect(act).toHaveBeenCalledTimes(1)
    fs.chmodSync(path.join(root, "state", "house-tools"), 0o500)
    await expect(once(root, "new", act)).rejects.toThrow("EACCES")
    fs.chmodSync(path.join(root, "state", "house-tools"), 0o700)
    expect(act).toHaveBeenCalledTimes(1)
  })
})

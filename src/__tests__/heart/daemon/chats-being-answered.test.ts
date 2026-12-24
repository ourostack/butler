import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { acquireSessionTurnLease } from "@harness/mind/session-transaction"
import { CHATS_BEING_ANSWERED } from "../../../heart/daemon/sanctuary-authority-root-lifecycle"

// Runs the check an upgrade makes against the harness's own turn locks, so a change to either shows here.
describe("the count of chats being answered", () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

  it("counts a turn on a person's chat until it ends, and not a crashed turn or his own thinking", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "chats-being-answered-"))
    roots.push(root)
    const count = () => execFileSync(process.execPath, ["-e", CHATS_BEING_ANSWERED, root], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    const session = (friend: string, channel: string) => path.join(root, "butler.ouro", "state", "sessions", friend, channel, "chat.json")
    expect(count()).toBe("0")
    const own = await acquireSessionTurnLease(session("self", "inner"))
    const crashed = await acquireSessionTurnLease(session("sam", "telegram"), { pid: 2 ** 30, getProcessStartedAt: () => "gone" })
    expect(count()).toBe("0")
    const turn = await acquireSessionTurnLease(session("rowan", "telegram"))
    expect(count()).toBe("1")
    await turn.release()
    expect(count()).toBe("0")
    await Promise.all([own.release(), crashed.release()])
  })
})

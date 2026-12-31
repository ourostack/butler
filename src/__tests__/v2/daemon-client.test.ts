import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { askDaemon } from "../../v2/daemon-client"
import { fakeDaemon } from "./fake-daemon"

let bundle: string
beforeEach(() => { bundle = fs.mkdtempSync(path.join(os.tmpdir(), "client-")) })
afterEach(() => { fs.rmSync(bundle, { recursive: true, force: true }) })

describe("asking the v2 daemon", () => {
  it("goes to the address the daemon left, with its key", async () => {
    const daemon = await fakeDaemon(bundle, () => ({ status: 409, text: '{"ok":false}' }))
    try {
      expect(await askDaemon(bundle, "POST", "/v1/turn", { message: "héllo" })).toEqual({ status: 409, body: { ok: false } })
      expect(await askDaemon(bundle, "GET", "/v1/health", undefined, 5_000)).toEqual({ status: 409, body: { ok: false } })
      expect(daemon.asked).toEqual([
        { method: "POST", url: "/v1/turn", authorization: "Bearer made-up-key", body: { message: "héllo" } },
        { method: "GET", url: "/v1/health", authorization: "Bearer made-up-key", body: undefined },
      ])
    } finally { await daemon.close() }
  })

  it("fails when there is no daemon, or it hangs up, stays silent too long or answers something else", async () => {
    await expect(askDaemon(bundle, "GET", "/v1/health")).rejects.toThrow("ENOENT")
    const replies = ["hangs up", "stays silent", "<html>"]
    const daemon = await fakeDaemon(bundle, () => ({ text: replies.shift()! }))
    try {
      await expect(askDaemon(bundle, "GET", "/v1/health")).rejects.toThrow("hang up")
      await expect(askDaemon(bundle, "GET", "/v1/health", undefined, 100)).rejects.toThrow()
      await expect(askDaemon(bundle, "GET", "/v1/health")).rejects.toThrow("JSON")
    } finally { await daemon.close() }
  })
})

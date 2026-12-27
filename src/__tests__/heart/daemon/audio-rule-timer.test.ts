import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const prepared = vi.hoisted(() => vi.fn())
vi.mock("../../../heart/daemon/sanctuary-package-management", async (original) => ({ ...await original<object>(), prepareSanctuaryPackageManagedBundle: prepared }))

import { keepAudioRuleCurrent, lookAtAudioRule } from "../../../heart/daemon/audio-rule-timer"
import { product } from "../../../products/butler"

const MINUTE = 60_000
let root: string
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audio-rule-timer-"))) })
afterEach(() => { vi.useRealTimers(); fs.rmSync(root, { recursive: true, force: true }) })

/** An agent whose media tools are this script. */
function agent(script: string, media: object = {}, name = "butler"): string {
  const agentRoot = path.join(root, "bundles", `${name}.ouro`)
  fs.mkdirSync(agentRoot, { recursive: true })
  const file = path.join(agentRoot, "media.cjs")
  fs.writeFileSync(file, script)
  fs.writeFileSync(path.join(agentRoot, "agent.json"), JSON.stringify({ mcpServers: { media: { command: process.execPath, args: [file], ...media } } }))
  return agentRoot
}

describe("the audio rule's timer", () => {
  it("looks a minute after he starts, every ten minutes until the rule is up to date or off, then every hour", async () => {
    vi.useFakeTimers()
    const answers = ["busy", "failed", "unread", "elsewhere", "updated", "current", "busy", "off", "no-credentials", "no-media-tools"]
    const look = vi.fn(async (_agentRoot: string, _settled: boolean) => answers.shift() ?? "off")
    keepAudioRuleCurrent("/bundles/butler.ouro", look)
    const seen: number[] = []
    for (let minute = 1; minute <= 41 + 60 * 5 + 10; minute++) {
      const before = look.mock.calls.length
      await vi.advanceTimersByTimeAsync(MINUTE)
      if (look.mock.calls.length > before) seen.push(minute)
    }
    expect(seen).toEqual([1, 11, 21, 31, 41, 101, 161, 171, 231, 291, 351])
    // The keys are compared until a look has found the rule up to date or off.
    expect(look.mock.calls.map(([, settled]) => settled)).toEqual([false, false, false, false, false, true, true, true, true, true, true])
    expect(look.mock.calls[0]![0]).toBe("/bundles/butler.ouro")
  })

  it("starts with him, once his files are this release's", async () => {
    vi.useFakeTimers()
    fs.mkdirSync(path.join(root, "bundles", "butler.ouro"), { recursive: true })
    const startup = product.startup!({ mode: "production", argv: ["node", "daemon-entry.js", "--package-managed-agent", "butler"], managedAgents: ["butler"], bundlesRoot: path.join(root, "bundles") })
    startup.preflight()
    expect(vi.getTimerCount()).toBe(0)
    startup.prepareManagedBundle()
    expect(prepared).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(1)
  })

  it("runs the program behind his media tools, with its settings", async () => {
    const agentRoot = agent("console.log([process.env.SAYS, process.cwd(), ...process.argv.slice(2)].join(' '))", { env: { SAYS: "hello" }, cwd: root })
    expect(await lookAtAudioRule(agentRoot, false)).toBe(`hello ${root} --update-audio-rule`)
    expect(await lookAtAudioRule(agentRoot, true)).toBe(`hello ${root} --update-audio-rule --settled`)
  })

  it("says so when there are no media tools, or they fail, and never throws", async () => {
    expect(await lookAtAudioRule(path.join(root, "nowhere"), false)).toBe("failed")
    expect(await lookAtAudioRule(agent("process.exit(3)"), false)).toBe("failed")
    expect(await lookAtAudioRule(agent(""), false)).toBe("failed")
    expect(await lookAtAudioRule(agent("", { command: path.join(root, "no-such-program") }), false)).toBe("failed")
    fs.writeFileSync(path.join(root, "agent.json"), "{}")
    expect(await lookAtAudioRule(root, false)).toBe("no-media-tools")
  })
})

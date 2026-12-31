import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const prepared = vi.hoisted(() => vi.fn())
vi.mock("../../../heart/daemon/sanctuary-package-management", async (original) => ({ ...await original<object>(), prepareSanctuaryPackageManagedBundle: prepared }))

import { keepAudioRuleCurrent, lookAtAudioRule } from "../../../heart/daemon/audio-rule-timer"
import { noteButlerStart } from "../../../heart/daemon/butler-restarts"
import { readButlerOperationalVisibility } from "../../../repertoire/butler-status"
import { product } from "../../../products/butler"

const MINUTE = 60_000
let root: string
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "audio-rule-timer-"))) })
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }) })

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
    const look = vi.fn(async (_agentRoot: string, _settled: boolean) => {
      const answer = answers.shift() ?? "off"
      if (answer === "failed") throw new Error("out of memory")
      return answer
    })
    keepAudioRuleCurrent("/bundles/butler.ouro", look)
    const seen: number[] = []
    for (let minute = 1; minute <= 41 + 60 * 6 + 10; minute++) {
      const before = look.mock.calls.length
      await vi.advanceTimersByTimeAsync(MINUTE)
      if (look.mock.calls.length > before) seen.push(minute)
    }
    expect(seen).toEqual([1, 11, 21, 31, 41, 101, 161, 171, 231, 291, 351, 411])
    // The keys are compared until a look has found the rule up to date or off.
    expect(look.mock.calls.map(([, settled]) => settled)).toEqual([false, false, false, false, false, true, true, true, true, true, true, true])
    expect(look.mock.calls[0]![0]).toBe("/bundles/butler.ouro")
  })

  it("starts with him, once his files are this release's", async () => {
    vi.useFakeTimers()
    vi.stubEnv("HOME", root)
    fs.mkdirSync(path.join(root, ".ouro-cli"))
    const looked = path.join(root, "looked")
    const agentRoot = agent(`require("node:fs").writeFileSync(${JSON.stringify(looked)}, "")`)
    fs.mkdirSync(path.join(agentRoot, "mcp"))
    fs.writeFileSync(path.join(agentRoot, "mcp", "media-mcp.mjs"), "// an edit of his own\n")
    const startup = product.startup!({ mode: "production", argv: ["node", "daemon-entry.js", "--package-managed-agent", "butler"], managedAgents: ["butler"], bundlesRoot: path.join(root, "bundles") })
    startup.preflight()
    expect(vi.getTimerCount()).toBe(0)
    noteButlerStart({ version: (JSON.parse(fs.readFileSync("package.json", "utf8")) as { version: string }).version, differs: [], at: Date.now() - MINUTE })
    // A start that breaks off after it has put his files back still keeps which ones he had edited.
    prepared.mockImplementationOnce(() => { fs.rmSync(path.join(agentRoot, "mcp", "media-mcp.mjs")); throw new Error("no space left") })
    expect(() => startup.prepareManagedBundle()).toThrow("no space left")
    expect(vi.getTimerCount()).toBe(0)
    const status = readButlerOperationalVisibility(agentRoot, "butler").restarts!.join("\n")
    expect(status).toContain("release files that had been edited before it: ")
    expect(status).toContain("mcp/media-mcp.mjs (changed)")
    expect(status).toContain("mcp/media-mcp.mjs (missing)")
    expect(status).toContain("the health check fails over this")
    startup.prepareManagedBundle()
    expect(prepared).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
    // It is his own media tools that look, in the folder he lives in.
    await vi.advanceTimersByTimeAsync(MINUTE)
    vi.useRealTimers()
    await vi.waitFor(() => { expect(fs.existsSync(looked)).toBe(true) }, { timeout: 20_000 })
  })

  it("runs the program behind his media tools, with its settings", async () => {
    const agentRoot = agent("console.log([process.env.SAYS, process.cwd(), ...process.argv.slice(2)].join(' '))", { env: { SAYS: "hello" }, cwd: root })
    expect(await lookAtAudioRule(agentRoot, false)).toBe(`hello ${root} --update-audio-rule`)
    expect(await lookAtAudioRule(agentRoot, true)).toBe(`hello ${root} --update-audio-rule --settled`)
  })

  it("says so when there are no media tools, or they fail", async () => {
    expect(await lookAtAudioRule(path.join(root, "nowhere"), false)).toBe("failed")
    expect(await lookAtAudioRule(agent("process.exit(3)"), false)).toBe("failed")
    expect(await lookAtAudioRule(agent(""), false)).toBe("failed")
    expect(await lookAtAudioRule(agent("", { command: path.join(root, "no-such-program") }), false)).toBe("failed")
    // Node refuses to start this one at all. The timer looks again after that too.
    await expect(lookAtAudioRule(agent("", { command: "" }), false)).rejects.toThrow()
    fs.writeFileSync(path.join(root, "agent.json"), "{}")
    expect(await lookAtAudioRule(root, false)).toBe("no-media-tools")
  })
})

import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runHealthCheck, whyNotHealthy } from "../../v2/health-check"
import { fakeDaemon } from "./fake-daemon"

let home: string, bundle: string
let daemon: Awaited<ReturnType<typeof fakeDaemon>>
let reply: { status?: number; text: string }
const telegram = (more: object) => ({ senses: { senses: [{ id: "a2a", connected: false }, { id: "telegram", connected: true, health: null, ...more }] } })
const well = { ready: true, can_answer: true, ...telegram({}) }
const says = (status: object): void => { reply = { text: JSON.stringify({ ...well, ...status }) } }

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "health-"))
  vi.stubEnv("HOME", home)
  fs.mkdirSync(path.join(home, ".ouro-cli"))
  bundle = path.join(home, "AgentBundles", "butler.ouro")
  daemon = await fakeDaemon(bundle, () => reply)
  says({})
})
afterEach(async () => { await daemon.close(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }) })

describe("his health check on the v2 engine", () => {
  it("passes when the engine, his model and Telegram all work", async () => {
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toBeNull()
    says(telegram({ health: { status: "running" } }))
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toBeNull()
    expect(daemon.asked[0]).toMatchObject({ method: "GET", url: "/v1/status" })
  })

  it.each([
    [{ ready: false }, "can't use his files"],
    [{ can_answer: false, cannot_answer: { reason: "sign_in" } }, "his model can't answer (sign_in)"],
    [{ can_answer: false }, "his model can't answer (undefined)"],
    [{ can_answer: null }, "hasn't answered yet since he was installed"],
    [telegram({ connected: false }), "Telegram isn't connected"],
    [{ senses: null }, "Telegram isn't connected"],
    [telegram({ health: { status: "error", detail: "it refuses the token" } }), "Telegram doesn't work: it refuses the token"],
  ])("fails for %j", async (status, reason) => {
    says(status)
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toContain(reason)
  })

  it("stays well when his model goes away after it has answered once in this container, since a restart wouldn't bring it back", async () => {
    fs.writeFileSync(path.join(home, "answered"), "")
    for (const can_answer of [null, false]) {
      says({ can_answer })
      expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toBeNull()
    }
    // A new install has a new container, whose files don't have it yet.
    fs.rmSync(path.join(home, "answered"))
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toContain("his model can't answer")
  })

  it("stays well when the internet goes away after he has been well, and not when his engine or Telegram's program does", async () => {
    const check = () => runHealthCheck(() => {}, path.join(home, "been-well"))
    const offline = { can_answer: false, ...telegram({ health: { status: "error", detail: "no route to host" } }) }
    says(offline)
    expect(await check()).toBe(1)
    says({})
    expect(await check()).toBe(0)
    says(offline)
    expect(await check()).toBe(0)
    says(telegram({ connected: false }))
    expect(await check()).toBe(1)
    says({ ready: false })
    expect(await check()).toBe(1)
  })

  it("fails when the engine errs or is away", async () => {
    reply = { status: 500, text: "{}" }
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toBe("the engine answers with an error (HTTP 500)")
    reply = { text: "hangs up" }
    expect(await whyNotHealthy(bundle, false, path.join(home, "answered"))).toBe("the engine doesn't answer")
  })

  it("keeps what it found, for whoever asks why he was restarted", async () => {
    const said: string[] = []
    const second = path.join(home, "AgentBundles", "sanctuary.ouro")
    fs.mkdirSync(second)
    expect(await runHealthCheck((text) => said.push(text), path.join(home, "been-well"))).toBe(1)
    fs.rmdirSync(second)
    says({ ready: false })
    expect(await runHealthCheck((text) => said.push(text), path.join(home, "been-well"))).toBe(1)
    says({})
    expect(await runHealthCheck((text) => said.push(text), path.join(home, "been-well"))).toBe(0)
    expect(said).toHaveLength(2)
    expect(said[0]).toContain("there are two of him")
    expect(said[1]).toMatch(/can't use his files.*\n.*unhealthy/su)
    const kept = JSON.parse(fs.readFileSync(path.join(home, ".ouro-cli", "butler-health-failures.json"), "utf8")) as { reason: string; ended?: string }[]
    expect(kept.map(({ ended }) => Boolean(ended))).toEqual([true, true])
  })
})

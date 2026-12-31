import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { externalEventRecordPath, readExternalEventRecord, recordExternalEvent, type ExternalEventInput, type ExternalEventRecord } from "@harness/heart/external-events/router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const health = vi.hoisted(() => ({ run: vi.fn(async () => ({})) }))
const usenet = vi.hoisted(() => ({ ready: vi.fn(async () => {}), verify: vi.fn(async () => ({ verified: true, reference: "queue paused" })) }))
vi.mock("../../senses/sanctuary-health-runner", () => ({ runSanctuaryHealthHabit: health.run }))
vi.mock("../../senses/sanctuary-runtime", async (original) => ({ ...await original<object>(), ensureSanctuarySourceRuntimeReady: usenet.ready }))
vi.mock("../../products/butler-telegram", async (original) => ({ ...await original<object>(), createSabQueueProtectiveStateVerifier: () => usenet.verify }))

import { FIXED_USENET_SYSTEM_FAILSAFE } from "../../senses/sanctuary-sab"
import { houseRunnerDeps, newsMessage, recordFinding, runHouse, startHouseRunner, tellHim, tellOwnerWithoutHim, type HouseRunnerDeps } from "../../v2/house-runner"
import { useButlerProduct } from "../test-helpers/butler-product"

const START = Date.parse("2026-12-31T18:02:00.000Z")
const MINUTE = 60_000
let home: string, agentRoot: string, eventRoot: string, now: number
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "house-"))
  agentRoot = path.join(home, "AgentBundles", "butler.ouro")
  eventRoot = path.join(home, "events")
  now = START
  fs.mkdirSync(path.join(agentRoot, "friends"), { recursive: true })
})
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }) })

function friend(name: string, more: object): void {
  const id = `00000000-0000-4000-8000-00000000000${name.length}`
  fs.writeFileSync(path.join(agentRoot, "friends", `${id}.json`), JSON.stringify({ id, name, trustLevel: "family", externalIds: [], tenantMemberships: [], toolPreferences: {}, notes: {}, totalTokens: 0, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", schemaVersion: 1, ...more }))
}
const owner = () => friend("Robin", { capabilityProfileId: "sanctuary-owner", externalIds: [{ provider: "telegram-user", externalId: "4242", linkedAt: "2026-01-01T00:00:00.000Z" }] })

/** The runner with an engine that answers with these, one after another; the last one stays. */
function runner(...answers: { status?: number; body: any }[]) {
  const asked: { route: string; body: any }[] = []
  const said: string[] = []
  const deps: HouseRunnerDeps = {
    agent: "butler", agentRoot, eventRoot, spoolRoot: path.join(home, "spool"),
    ask: async (_bundle, _method, route, body) => {
      asked.push({ route, body })
      const answer = answers.length > 1 ? answers.shift()! : answers[0]!
      if (answer.status === 0) throw new Error("socket hang up")
      return { status: 200, ...answer }
    },
    check: async () => {}, stillInPlace: async () => ({ verified: true, reference: "queue paused" }),
    sleep: async () => {}, now: () => now, say: (line) => { said.push(line) },
  }
  return { deps, asked, said }
}
const quiet = { body: { status: "completed", delivered: [] } }
const told = { body: { status: "completed", delivered: [{ sense: "telegram" }] } }
const finding = (summary: string, more: Partial<ExternalEventInput> = {}): ExternalEventRecord =>
  recordFinding({ agent: "butler", source: "sanctuary-health", eventType: "health.observed", eventId: "disk:1", transition: "opened", summary, evidence: [summary], ...more }, eventRoot)

describe("what the house runner finds", () => {
  useButlerProduct()

  it("becomes one turn of his own, with the facts and where the owner is", async () => {
    owner()
    friend("Kim", {})
    finding("Disk 1 is 51°C", { receivedAt: "2026-12-31T18:01:00.000Z" })
    finding("media is exited", { eventId: "container:2", evidence: ["media is exited", "exit code 137"], receivedAt: "2026-12-31T18:01:00.000Z" })
    const { deps, asked } = runner(quiet)
    expect(await tellHim(deps)).toBe(true)
    expect(asked).toHaveLength(1)
    expect(asked[0]!.route).toBe("/v1/conversations/house/messages")
    expect(asked[0]!.body).toMatchObject({ transport: "house", trust: "own", inbound_key: expect.stringMatching(/^house:/u) })
    expect(asked[0]!.body.message).toContain("- New: media is exited (the house check, 2026-12-31T18:01:00.000Z)\n  - exit code 137\n- New: Disk 1 is 51°C (the house check, 2026-12-31T18:01:00.000Z)\n\n")
    expect(asked[0]!.body.message).toContain("Send it to the owner (telegram:4242) with send_message. If you told anyone")
    expect(await tellHim(deps)).toBe(false)
    expect(asked).toHaveLength(1)
  })

  it("stays quiet for a reading that drifts, and comes back when it gets worse", async () => {
    const { deps, asked } = runner(quiet)
    finding("Disk 1 is 51°C")
    await tellHim(deps)
    finding("Disk 1 is 52.5°C", { transition: "changed" })
    expect(await tellHim(deps)).toBe(false)
    finding("Disk 1 is 60°C", { transition: "changed" })
    expect(await tellHim(deps)).toBe(true)
    expect(asked[1]!.body.message).toContain("- Changed: Disk 1 is 60°C")
  })

  it("brings up that a problem is over only when somebody had been told of it", async () => {
    const { deps, asked } = runner(quiet)
    finding("Disk 1 is 51°C")
    await tellHim(deps)
    finding("recovered: Disk 1 is 51°C", { transition: "recovered" })
    expect(await tellHim(deps)).toBe(false)

    const writes = runner(told)
    finding("Disk 1 is 51°C", { transition: "opened" })
    expect(await tellHim(writes.deps)).toBe(true)
    finding("recovered: Disk 1 is 51°C", { transition: "recovered" })
    expect(await tellHim(writes.deps)).toBe(true)
    expect(writes.asked[1]!.body.message).toContain("- Over now: recovered: Disk 1 is 51°C")
    expect(asked).toHaveLength(1)
  })

  it("isn't lost or told twice when the engine goes away in the middle", async () => {
    finding("Disk 1 is 51°C")
    const { deps, asked } = runner({ status: 0, body: {} }, { status: 500, body: { error: { message: "no model" } } }, { status: 503, body: {} }, { body: { status: "in_progress" } })
    await expect(tellHim(deps)).rejects.toThrow("socket hang up")
    // Seen while he is being told: it waits for the next turn.
    finding("Disk 1 is 71°C", { transition: "changed" })
    await expect(tellHim(deps)).rejects.toThrow("his turn didn't work: no model")
    await expect(tellHim(deps)).rejects.toThrow("his turn didn't work: HTTP 503")
    expect(await tellHim(deps)).toBe(true)
    expect(new Set(asked.map(({ body }) => body.inbound_key)).size).toBe(1)
    expect(await tellHim(deps)).toBe(true)
    expect(asked.at(-1)!.body.message).toContain("Disk 1 is 71°C")
    expect(asked.at(-1)!.body.inbound_key).not.toBe(asked[0]!.body.inbound_key)
  })

  it("gets a new key when the engine gave the old one up", async () => {
    finding("Disk 1 is 51°C")
    const { deps, asked } = runner({ body: { status: "abandoned", text: "gave up after 3 attempts" } }, quiet)
    await expect(tellHim(deps)).rejects.toThrow("his turn was given up: gave up after 3 attempts")
    expect(await tellHim(deps)).toBe(true)
    expect(asked[1]!.body.message).toBe(asked[0]!.body.message)
    expect(asked[1]!.body.inbound_key).not.toBe(asked[0]!.body.inbound_key)
  })

  it("puts away news whose events were settled before a runner was cut off", async () => {
    const { recordPath } = finding("Disk 1 is 51°C")
    const { deps } = runner({ status: 0, body: {} }, quiet)
    await expect(tellHim(deps)).rejects.toThrow()
    const file = path.join(agentRoot, "state", "house-runner", "news.json")
    const news = fs.readFileSync(file, "utf8")
    await tellHim(deps)
    const { version } = readExternalEventRecord(recordPath)
    fs.writeFileSync(file, news)
    await tellHim(deps)
    expect(fs.existsSync(file)).toBe(false)
    expect(readExternalEventRecord(recordPath).version).toBe(version)
  })

  it("leaves alone what is another's, damaged, or still held by v1's last turn", async () => {
    recordExternalEvent({ agent: "somebody", source: "x", eventType: "x", eventId: "x" }, { root: eventRoot })
    const { recordPath } = finding("Disk 1 is 51°C")
    fs.writeFileSync(path.join(path.dirname(recordPath), "broken.json"), "{")
    const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as object
    const held = { ...record, executionState: "running", claimOwner: "v1", claimExpiresAt: new Date(now + 20_000).toISOString() }
    fs.writeFileSync(recordPath, JSON.stringify(held))
    const { deps } = runner(quiet)
    expect(await tellHim(deps)).toBe(false)
    now += 30_000
    expect(await tellHim(deps)).toBe(true)
    fs.writeFileSync(recordPath, JSON.stringify({ ...record, executionState: "dead_letter" }))
    expect(await tellHim(deps)).toBe(false)
  })

  it("names what it can when an event says little", () => {
    const record = { ...finding("x"), source: "somewhere", summary: null, evidence: [], eventId: "thing:1", receivedAt: "2026-12-31T18:01:00.000Z" }
    expect(newsMessage([record], null)).toContain("- New: thing:1 (somewhere, 2026-12-31T18:01:00.000Z)")
    expect(newsMessage([record], null)).toContain("Send it to the owner with send_message")
    const first = { name: "Helper", sense: "a2a" as const, conversation: "did:key:z6MkfakeHelper" }
    expect(newsMessage([record], "4242", first)).toContain("Send it to Helper with `send_message` (sense `a2a`, conversation `did:key:z6MkfakeHelper`), who passes on what the owner needs. If that can't be delivered, send it to the owner (telegram:4242) instead, and say first that Helper can't be reached.")
    expect(newsMessage([record], "4242", first)).toContain("once the owner has said yes in their own chat with you (telegram:4242). Nobody else's yes counts.")
  })
})

describe("downloads the server paused while his model is away", () => {
  useButlerProduct()

  function paused(more: object = {}, verified = true): string {
    const input = { agent: "butler", source: "sanctuary-usenet", eventType: "usenet.protective_action", eventId: "incident-1" }
    const recordPath = externalEventRecordPath(eventRoot, input)
    const like = recordExternalEvent({ ...input, source: "template", summary: "downloads are paused", priority: "critical" }, { root: eventRoot })
    fs.rmSync(path.dirname(like.recordPath), { recursive: true })
    fs.mkdirSync(path.dirname(recordPath), { recursive: true })
    fs.writeFileSync(recordPath, JSON.stringify({
      ...like, ...input, recordPath,
      privilegedProtectiveAction: { action: "sabnzbd.pause", actionReceipt: "r", transitionId: "paused:1", critical: true, createdAt: new Date(START).toISOString(), expiresAt: new Date(START + 15 * MINUTE).toISOString(), verification: { verified, digest: "a".repeat(64), observedAt: new Date(START).toISOString() } }, ...more,
    }))
    return recordPath
  }
  /** His turn failed, and this is how the engine answers after that. */
  async function failed(...answers: { status?: number; body: any }[]) {
    const after = runner({ status: 500, body: {} }, ...answers)
    await expect(tellHim(after.deps)).rejects.toThrow()
    after.asked.length = 0
    return after
  }

  it("are told to the owner once, after two minutes, in the words written for it", async () => {
    owner()
    const recordPath = paused()
    const { deps, asked } = await failed({ body: { can_answer: null } }, { body: { ok: true } })
    await tellOwnerWithoutHim(deps)
    expect(asked).toEqual([])
    now += 2 * MINUTE
    await tellOwnerWithoutHim(deps)
    expect(asked).toEqual([
      { route: "/v1/status", body: undefined },
      { route: "/v1/senses/telegram/send", body: { conversation_id: "4242", text: FIXED_USENET_SYSTEM_FAILSAFE, idempotency_key: "system-failsafe:paused:1" } },
    ])
    expect(readExternalEventRecord(recordPath).privilegedFailsafe?.verificationRef).toBe("queue paused")
    await tellOwnerWithoutHim(deps)
    expect(asked).toHaveLength(2)
  })

  it("aren't when he can answer, they run again, the owner has no chat, or it is too late", async () => {
    await tellOwnerWithoutHim(runner(quiet).deps)
    paused()
    const { deps, asked } = await failed({ body: { can_answer: true } }, { body: { can_answer: false } })
    now += 2 * MINUTE
    await tellOwnerWithoutHim(deps)
    await tellOwnerWithoutHim({ ...deps, stillInPlace: async () => ({ verified: false, reference: "running" }) })
    await tellOwnerWithoutHim(deps)
    expect(asked.map(({ route }) => route)).toEqual(["/v1/status", "/v1/status", "/v1/status"])
    now += 15 * MINUTE
    await tellOwnerWithoutHim(deps)
    expect(asked).toHaveLength(3)
  })

  it("are tried again when Telegram didn't take it", async () => {
    owner()
    paused()
    const { deps } = await failed({ body: { can_answer: false } }, { status: 503, body: { error: { message: "not connected" } } }, { body: { can_answer: false } }, { status: 502, body: {} })
    now += 2 * MINUTE
    await expect(tellOwnerWithoutHim(deps)).rejects.toThrow("downloads are paused: not connected")
    await expect(tellOwnerWithoutHim(deps)).rejects.toThrow("downloads are paused: HTTP 502")
  })
})

describe("running it", () => {
  it("checks the house on the quarter hour, looks for events all the time, and goes on after a failure", async () => {
    const { deps, said, asked } = runner({ status: 0, body: {} })
    fs.mkdirSync(deps.spoolRoot)
    const slept: number[] = []
    const checks: number[] = []
    let naps = 0
    void runHouse({
      ...deps,
      check: async (_agent, submit) => {
        checks.push(now)
        if (checks.length === 1) throw new Error("the house doesn't answer")
        submit({ agent: "butler", source: "sanctuary-health", eventType: "health.observed", eventId: "disk:1", transition: "opened", summary: "Disk 1 is 51°C" })
      },
      sleep: async (milliseconds) => {
        slept.push(milliseconds)
        // The clock follows the slow loop, and all of them rest for good after a while.
        if (milliseconds > 5 * MINUTE) now += milliseconds
        await new Promise((resolve) => { naps++ < 60 ? setTimeout(resolve, 1) : undefined })
      },
    })
    await vi.waitFor(() => { expect(naps).toBeGreaterThan(60) })
    expect(slept[0]).toBe(13 * MINUTE)
    expect(checks.slice(0, 2)).toEqual([Date.parse("2026-12-31T18:15:00.000Z"), Date.parse("2026-12-31T18:30:00.000Z")])
    expect(said[0]).toBe("the house runner: the house doesn't answer. Trying again in 900 s")
    expect(asked.length).toBeGreaterThan(1)
    expect(said.filter((line) => line.includes("socket hang up")).slice(0, 2)).toEqual(["the house runner: socket hang up. Trying again in 30 s", "the house runner: socket hang up. Trying again in 60 s"])
    expect(slept).toContain(5_000)
  })

  it("starts under his name, with the audio rule beside it", async () => {
    const { deps } = runner(quiet)
    const keepAudioRule = vi.fn()
    void startHouseRunner({ ...deps, sleep: () => new Promise(() => {}) }, keepAudioRule)
    await vi.waitFor(() => { expect(keepAudioRule).toHaveBeenCalledWith(agentRoot) })
  })

  it("uses the real house on the server", async () => {
    const deps = houseRunnerDeps("butler", agentRoot)
    expect(deps).toMatchObject({ agent: "butler", agentRoot, spoolRoot: "/run/ouro-events" })
    const submit = vi.fn()
    await deps.check("butler", submit)
    expect(health.run).toHaveBeenCalledWith("butler", { submitEvidence: submit })
    expect(await deps.stillInPlace({} as never)).toEqual({ verified: true, reference: "queue paused" })
    expect(usenet.ready).toHaveBeenCalledWith("butler", "sanctuary-usenet")
    await deps.sleep(1)
    expect(Math.abs(deps.now() - Date.now())).toBeLessThan(1_000)
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    deps.say("hello")
    expect(write).toHaveBeenCalledWith("hello\n")
    write.mockRestore()
  })
})

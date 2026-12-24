import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { afterEach, describe, expect, it } from "vitest"

const roots: string[] = []
afterEach(() => { for (const value of roots.splice(0)) fs.rmSync(value, { recursive: true, force: true }) })

function root(name: string): string {
  const value = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`))
  roots.push(value)
  return value
}

function envelope(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    agent: "sanctuary",
    source: "sanctuary-usenet",
    eventType: "usenet.protective_action",
    incidentKey: "spend-guard",
    transitionId: "2026-08-29:pause:50000:20",
    observationRevision: "a".repeat(64),
    action: "sabnzbd.pause",
    actionReceipt: "sabnzbd:pause:2026-08-29:50000:20",
    protectiveStateVerified: true,
    protectiveStateDigest: "d".repeat(64),
    protectiveStateObservedAt: "2026-08-29T19:55:01.000Z",
    critical: true,
    summary: "SABnzbd was paused after article success fell below the spend guard.",
    evidence: ["50,000 articles attempted; 20% succeeded."],
    createdAt: "2026-08-29T19:55:00.000Z",
    expiresAt: "2026-08-29T20:10:00.000Z",
    nonce: "b".repeat(64),
    ...overrides,
  }
}

function envelopeName(value: Record<string, unknown>): string {
  return `${createHash("sha256").update(`${value.source}\0${value.incidentKey}\0${value.transitionId}`).digest("hex")}.json`
}

function writeSpoolFile(spoolRoot: string, value: Record<string, unknown>, mode = 0o444): string {
  const filePath = path.join(spoolRoot, envelopeName(value))
  fs.writeFileSync(filePath, `${JSON.stringify(value)}\n`, { mode })
  fs.chmodSync(filePath, mode)
  return filePath
}

function producerOptions(spoolRoot: string, nonce = "b".repeat(64)) {
  return {
    spoolRoot,
    effectiveUid: 0,
    expectedSpoolOwnerUid: process.getuid?.() ?? 0,
    now: () => "2026-08-29T19:55:00.000Z",
    nonce: () => nonce,
  }
}

function runProducerProcess(producerPath: string, input: Record<string, unknown>, options: { spoolRoot: string; nonce: string; maxSpoolFiles?: number }): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const program = `import { emitEvent } from ${JSON.stringify(pathToFileURL(producerPath).href)}; try { const result = emitEvent(${JSON.stringify(input)}, { spoolRoot: ${JSON.stringify(options.spoolRoot)}, effectiveUid: 0, expectedSpoolOwnerUid: process.getuid(), now: () => ${JSON.stringify("2026-08-29T19:55:00.000Z")}, nonce: () => ${JSON.stringify(options.nonce)}, maxSpoolFiles: ${JSON.stringify(options.maxSpoolFiles)} }); process.stdout.write(JSON.stringify(result)); } catch (error) { process.stderr.write(error.message); process.exitCode = 1 }`
    const child = spawn(process.execPath, ["--input-type=module", "--eval", program], { stdio: ["ignore", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    child.stdout.on("data", (chunk) => { stdout += String(chunk) })
    child.stderr.on("data", (chunk) => { stderr += String(chunk) })
    child.on("close", (code) => resolve({ code, stdout, stderr }))
  })
}

describe("root event producer", () => {
  it("writes one canonical bounded envelope with fsync and atomic no-replace publication and is idempotent", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?test=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions>): { filePath: string; created: boolean }
    }
    const spoolRoot = root("ouro-producer")
    fs.chmodSync(spoolRoot, 0o755)
    const input = envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined })
    const first = producer.emitEvent(input, producerOptions(spoolRoot))
    const second = producer.emitEvent(input, { ...producerOptions(spoolRoot, "c".repeat(64)), now: () => "2026-08-29T19:56:00.000Z" })

    expect(first).toEqual({ filePath: path.join(spoolRoot, envelopeName(envelope())), created: true })
    expect(second).toEqual({ filePath: first.filePath, created: false })
    expect(fs.readdirSync(spoolRoot)).toEqual([path.basename(first.filePath)])
    expect(fs.statSync(first.filePath).mode & 0o777).toBe(0o444)
    expect(JSON.parse(fs.readFileSync(first.filePath, "utf8"))).toMatchObject({ ...envelope(), createdAt: "2026-08-29T19:55:00.000Z", expiresAt: "2026-08-29T20:10:00.000Z", nonce: "b".repeat(64) })
  })

  it("publishes a health observation through the existing privileged spool", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?observation=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions>): { filePath: string; created: boolean }
    }
    const spoolRoot = root("ouro-producer-observation")
    fs.chmodSync(spoolRoot, 0o755)
    const input = envelope({
      eventType: "usenet.health_observation",
      action: "usenet.observe",
      actionReceipt: "usenet:provider-health:indeterminate",
      incidentKey: "provider-health",
      transitionId: "indeterminate:20260829T195500Z",
      createdAt: undefined,
      expiresAt: undefined,
      nonce: undefined,
    })

    const result = producer.emitEvent(input, producerOptions(spoolRoot))

    expect(result.created).toBe(true)
    expect(JSON.parse(fs.readFileSync(result.filePath, "utf8"))).toMatchObject({ eventType: "usenet.health_observation", action: "usenet.observe", incidentKey: "provider-health" })
  })

  it("rejects non-root CLI execution, traversal, oversized content, and conflicting transition reuse", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?negative=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions>): unknown
    }
    const spoolRoot = root("ouro-producer-negative")
    fs.chmodSync(spoolRoot, 0o755)
    expect(() => producer.emitEvent(envelope(), { ...producerOptions(spoolRoot), effectiveUid: 10001 })).toThrow("must run as root")
    expect(() => producer.emitEvent(envelope(), { ...producerOptions(spoolRoot), expectedSpoolOwnerUid: 0 })).toThrow("root-owned")
    expect(() => producer.emitEvent(envelope({ incidentKey: "../escape" }), producerOptions(spoolRoot))).toThrow("invalid")
    expect(() => producer.emitEvent(envelope({ summary: "x".repeat(4097) }), producerOptions(spoolRoot))).toThrow("bounded")
    expect(() => producer.emitEvent(envelope({ action: "usenet.observe" }), producerOptions(spoolRoot))).toThrow("invalid")
    expect(() => producer.emitEvent(envelope({ action: "prowlarr.disable-indexer", transitionId: "retired-prowlarr-action" }), producerOptions(spoolRoot))).toThrow("invalid")
    expect(() => producer.emitEvent(envelope({ eventType: "usenet.health_observation" }), producerOptions(spoolRoot))).toThrow("invalid")
    expect(() => producer.emitEvent(envelope({ eventType: "usenet.health_observation", action: "usenet.observe", transitionId: "recovered:daily" }), producerOptions(spoolRoot))).toThrow("invalid")
    producer.emitEvent(envelope(), producerOptions(spoolRoot))
    expect(() => producer.emitEvent(envelope({ summary: "different" }), { ...producerOptions(spoolRoot, "c".repeat(64)), now: () => "2026-08-29T19:56:00.000Z" })).toThrow("transition already exists with different content")
  })

  it("publishes without replacement when concurrent processes emit conflicting content", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const spoolRoot = root("ouro-producer-concurrent")
    fs.chmodSync(spoolRoot, 0o755)
    const outcomes = await Promise.all([
      runProducerProcess(producerPath, envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, summary: "first contender" }), { spoolRoot, nonce: "c".repeat(64) }),
      runProducerProcess(producerPath, envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, summary: "second contender" }), { spoolRoot, nonce: "d".repeat(64) }),
    ])

    expect(outcomes.filter((outcome) => outcome.code === 0)).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.stderr.includes("different content")), JSON.stringify(outcomes)).toHaveLength(1)
    expect(fs.readdirSync(spoolRoot)).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(path.join(spoolRoot, fs.readdirSync(spoolRoot)[0]!), "utf8")).summary).toMatch(/contender/u)
  })

  it("recovers a dead producer lock and publishes a single-link final file without hard links", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?recovery=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions>): { filePath: string; created: boolean }
    }
    const spoolRoot = root("ouro-producer-recovery")
    fs.chmodSync(spoolRoot, 0o755)
    const value = envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined })
    const lockDir = path.join(spoolRoot, ".producer.lock")
    fs.mkdirSync(lockDir)
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ token: "stale-token", pid: process.pid, processStart: "reused-pid", leaseUntil: new Date(0).toISOString() }))
    fs.writeFileSync(path.join(lockDir, "event.tmp"), "partial")

    const result = producer.emitEvent(value, producerOptions(spoolRoot))
    expect(result.created).toBe(true)
    expect(fs.statSync(result.filePath).nlink).toBe(1)
    expect(fs.existsSync(lockDir)).toBe(false)
    expect(fs.readFileSync(producerPath, "utf8")).not.toContain("fs.linkSync(")
  })

  it("fails closed on a dangling producer lock instead of retrying forever", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?dangling-lock=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions>): unknown
    }
    const spoolRoot = root("ouro-producer-dangling-lock")
    fs.chmodSync(spoolRoot, 0o755)
    fs.symlinkSync("missing-lock-target", path.join(spoolRoot, ".producer.lock"))

    expect(() => producer.emitEvent(envelope(), producerOptions(spoolRoot))).toThrow("event transition publication lock is unsafe")
  })

  it("prunes only canonical safely-opened envelopes expired past grace on every detector tick", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?maintenance=${Date.now()}`) as {
      maintainSpool(options: ReturnType<typeof producerOptions> & { graceMs: number }): { pruned: number; preserved: number }
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions> & { graceMs: number; maxSpoolFiles: number }): { created: boolean }
    }
    const spoolRoot = root("ouro-producer-maintenance")
    fs.chmodSync(spoolRoot, 0o755)
    const expired = envelope({ createdAt: "2026-08-27T19:00:00.000Z", expiresAt: "2026-08-27T20:00:00.000Z", transitionId: "expired", nonce: "1".repeat(64) })
    const recent = envelope({ createdAt: "2026-08-29T19:40:00.000Z", expiresAt: "2026-08-29T20:10:00.000Z", transitionId: "recent", nonce: "2".repeat(64) })
    const expiredPath = writeSpoolFile(spoolRoot, expired)
    const recentPath = writeSpoolFile(spoolRoot, recent)
    const invalidPath = path.join(spoolRoot, `${"a".repeat(64)}.json`)
    fs.writeFileSync(invalidPath, "not-json", { mode: 0o444 })
    fs.chmodSync(invalidPath, 0o444)
    const options = { ...producerOptions(spoolRoot), graceMs: 60 * 60_000 }

    expect(producer.maintainSpool(options)).toEqual({ pruned: 1, preserved: 2 })
    expect(fs.existsSync(expiredPath)).toBe(false)
    expect(fs.existsSync(recentPath)).toBe(true)
    expect(fs.existsSync(invalidPath)).toBe(true)
    expect(producer.emitEvent(envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, incidentKey: "after-prune", transitionId: "after-prune" }), { ...options, maxSpoolFiles: 3 }).created).toBe(true)
  })

  it("fails closed at bounded spool capacity while preserving existing idempotency", async () => {
    const producerPath = path.resolve(__dirname, "../../../deploy/unraid/ouro-events/emit-event.mjs")
    const producer = await import(`${pathToFileURL(producerPath).href}?capacity=${Date.now()}`) as {
      emitEvent(input: Record<string, unknown>, options: ReturnType<typeof producerOptions> & { maxSpoolFiles: number }): { filePath: string; created: boolean }
    }
    const spoolRoot = root("ouro-producer-capacity")
    fs.chmodSync(spoolRoot, 0o755)
    const firstInput = envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, incidentKey: "capacity-1", transitionId: "capacity-1" })
    const options = { ...producerOptions(spoolRoot), maxSpoolFiles: 1 }
    expect(producer.emitEvent(firstInput, options).created).toBe(true)
    expect(producer.emitEvent(firstInput, options).created).toBe(false)
    expect(() => producer.emitEvent(envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, incidentKey: "capacity-2", transitionId: "capacity-2" }), options)).toThrow("capacity")
    expect(fs.readdirSync(spoolRoot).filter((name) => name.endsWith(".json"))).toHaveLength(1)

    const concurrentRoot = root("ouro-producer-concurrent-capacity")
    fs.chmodSync(concurrentRoot, 0o755)
    const outcomes = await Promise.all([1, 2].map((index) => runProducerProcess(producerPath, envelope({ createdAt: undefined, expiresAt: undefined, nonce: undefined, incidentKey: `bounded-${index}`, transitionId: `bounded-${index}` }), { spoolRoot: concurrentRoot, nonce: String(index).repeat(64), maxSpoolFiles: 1 })))
    expect(outcomes.filter((outcome) => outcome.code === 0)).toHaveLength(1)
    expect(outcomes.filter((outcome) => outcome.stderr.includes("capacity"))).toHaveLength(1)
    expect(fs.readdirSync(concurrentRoot).filter((name) => name.endsWith(".json"))).toHaveLength(1)
  })
})

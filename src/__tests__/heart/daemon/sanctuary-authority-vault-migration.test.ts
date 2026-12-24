import { afterEach, describe, expect, it, vi } from "vitest"
import { migrateSanctuaryAuthorityVault, VAULT_BUSY_WAITS_MS } from "../../../heart/daemon/sanctuary-authority-vault-migration"
import { createLogger, type LogEvent } from "@harness/nerves/index"
import { setRuntimeLogger } from "@harness/nerves/runtime"

const runtime = vi.hoisted(() => ({
  refreshRuntimeCredentialConfig: vi.fn(), refreshMachineRuntimeCredentialConfig: vi.fn(),
  upsertRuntimeCredentialConfig: vi.fn(), upsertMachineRuntimeCredentialConfig: vi.fn(),
}))
vi.mock("@harness/heart/runtime-credentials", () => runtime)
const oldToken = "123:oldTokenabcdefghijklmnopqrstuvwxyz"
const newToken = "123:newTokenabcdefghijklmnopqrstuvwxyz"
function fixture() {
  vi.spyOn(process, "getuid").mockReturnValue(0)
  vi.spyOn(process, "getgid").mockReturnValue(0)
  let portable: Record<string, unknown> = { telegramBotToken: oldToken, telegramAuthorizedUserId: "42", telegramAuthorizedChatId: "42", mail: { untouched: "portable" } }
  let machine: Record<string, unknown> = { telegramBotToken: oldToken, telegramAuthorizedUserId: "42", telegramAuthorizedChatId: "42", sabnzbdApiKey: "unrelated-fixture" }
  runtime.refreshRuntimeCredentialConfig.mockImplementation(async () => ({ ok: true, config: structuredClone(portable) }))
  runtime.refreshMachineRuntimeCredentialConfig.mockImplementation(async () => ({ ok: true, config: structuredClone(machine) }))
  runtime.upsertRuntimeCredentialConfig.mockImplementation(async (_agent, value) => { portable = structuredClone(value) })
  runtime.upsertMachineRuntimeCredentialConfig.mockImplementation(async (_agent, _machine, value) => { machine = structuredClone(value) })
  return { values: () => ({ portable, machine }) }
}
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks() })
describe("fixed Sanctuary vault handoff", () => {
  it("reads and writes the vault of the Butler under the name it is given, on the same machine id", async () => {
    fixture()
    await migrateSanctuaryAuthorityVault("restore", { token: newToken, botId: "123", ownerUserId: "42", ownerChatId: "42" }, "butler")
    expect(runtime.refreshRuntimeCredentialConfig).toHaveBeenCalledWith("butler")
    expect(runtime.refreshMachineRuntimeCredentialConfig).toHaveBeenCalledWith("butler", "sanctuary")
    expect(runtime.upsertRuntimeCredentialConfig).toHaveBeenCalledWith("butler", expect.anything())
    expect(runtime.upsertMachineRuntimeCredentialConfig).toHaveBeenCalledWith("butler", "sanctuary", expect.anything())
  })
  it("defaults to the pre-rename name when no single Butler bundle is mounted", async () => {
    fixture()
    await migrateSanctuaryAuthorityVault("presence")
    expect(runtime.refreshRuntimeCredentialConfig).toHaveBeenCalledWith("sanctuary")
  })
  it("emits a non-secret audit event without recording snapshot credentials", async () => {
    fixture()
    const events: LogEvent[] = []
    setRuntimeLogger(createLogger({ sinks: [(event) => { events.push(event) }] }))
    try {
      await migrateSanctuaryAuthorityVault("snapshot")
      expect(events).toContainEqual(expect.objectContaining({ event: "daemon.sanctuary_vault_handoff_requested", meta: { operation: "snapshot" } }))
      expect(JSON.stringify(events)).not.toContain(oldToken)
    } finally { setRuntimeLogger(null) }
  })
  it("refuses a restoration whose token persists but configured owner coordinates do not", async () => {
    fixture()
    runtime.refreshRuntimeCredentialConfig.mockResolvedValue({ ok: true, config: { telegramBotToken: newToken, telegramAuthorizedUserId: "99", telegramAuthorizedChatId: "99" } })
    runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValue({ ok: true, config: {} })
    await expect(migrateSanctuaryAuthorityVault("restore", { token: newToken, botId: "123", ownerUserId: "42", ownerChatId: "42" })).rejects.toThrow(/readback/u)
  })
  it("waits out a vault that is refusing logins, then goes on", async () => {
    fixture()
    const busy = { ok: false, reason: "unavailable", error: "vault login for butler@example.invalid failed: HTTP 429 Too many login requests" }
    runtime.refreshRuntimeCredentialConfig.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy)
    runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValueOnce(busy)
    const pause = vi.fn(async () => undefined)
    expect(await migrateSanctuaryAuthorityVault("presence", undefined, "butler", pause)).toEqual({ tokenPresent: true })
    expect(pause.mock.calls).toEqual([[65_000], [65_000], [65_000]])
  })
  it("says the vault is busy when it refuses for longer than the waits, naming no account", async () => {
    fixture()
    runtime.refreshRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason: "unavailable", error: "vault login for butler@example.invalid failed: HTTP 429 Too many login requests" })
    const pause = vi.fn(async () => undefined)
    const failure = await migrateSanctuaryAuthorityVault("remove", undefined, "butler", pause).catch((error: unknown) => error as Error)
    expect(failure).toMatchObject({ code: "vault-busy", message: "Sanctuary vault is refusing logins: too many login requests" })
    expect(pause).toHaveBeenCalledTimes(VAULT_BUSY_WAITS_MS.length)
    expect(runtime.upsertRuntimeCredentialConfig).not.toHaveBeenCalled()
  })
  it("never waits for a failure that waiting can't fix", async () => {
    fixture()
    runtime.refreshRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason: "unavailable", error: "username or password is incorrect" })
    const pause = vi.fn(async () => undefined)
    await expect(migrateSanctuaryAuthorityVault("presence", undefined, "butler", pause)).rejects.toThrow("Sanctuary vault owner is unavailable")
    expect(pause).not.toHaveBeenCalled()
  })
  it("snapshots matching bot/owner identity without writing either owner", async () => {
    fixture()
    expect(await migrateSanctuaryAuthorityVault("presence")).toEqual({ tokenPresent: true })
    expect(await migrateSanctuaryAuthorityVault("snapshot")).toEqual({ token: oldToken, botId: "123", ownerUserId: "42", ownerChatId: "42" })
    expect(runtime.upsertRuntimeCredentialConfig).not.toHaveBeenCalled()
    expect(runtime.upsertMachineRuntimeCredentialConfig).not.toHaveBeenCalled()
  })
  it("removes from both owners, preserves unrelated fields, verifies readback, and retries a partial write", async () => {
    const f = fixture()
    runtime.upsertMachineRuntimeCredentialConfig.mockRejectedValueOnce(new Error("vault unavailable"))
    await expect(migrateSanctuaryAuthorityVault("remove")).rejects.toThrow("vault unavailable")
    expect(f.values().portable.telegramBotToken).toBeUndefined()
    expect(f.values().machine.telegramBotToken).toBe(oldToken)
    expect(await migrateSanctuaryAuthorityVault("remove")).toEqual({ tokenAbsent: true })
    expect(await migrateSanctuaryAuthorityVault("absent")).toEqual({ tokenAbsent: true })
    expect(await migrateSanctuaryAuthorityVault("presence")).toEqual({ tokenPresent: false })
    expect(f.values()).toEqual({
      portable: { telegramAuthorizedUserId: "42", telegramAuthorizedChatId: "42", mail: { untouched: "portable" } },
      machine: { telegramAuthorizedUserId: "42", telegramAuthorizedChatId: "42", sabnzbdApiKey: "unrelated-fixture" },
    })
  })
  it("hands only the current token to the canonical portable owner and leaves the machine token absent", async () => {
    const f = fixture()
    await migrateSanctuaryAuthorityVault("remove")
    expect(await migrateSanctuaryAuthorityVault("restore", { token: newToken, botId: "123", ownerUserId: "42", ownerChatId: "42" })).toEqual({ restored: true })
    expect(f.values().portable.telegramBotToken).toBe(newToken)
    expect(f.values().machine.telegramBotToken).toBeUndefined()
  })
  it("refuses token residue and a write which did not actually persist", async () => {
    fixture()
    await expect(migrateSanctuaryAuthorityVault("absent")).rejects.toThrow(/residue/u)
    runtime.upsertRuntimeCredentialConfig.mockResolvedValue(undefined)
    await expect(migrateSanctuaryAuthorityVault("remove")).rejects.toThrow(/residue/u)
  })
  it("refuses a lost restoration write", async () => {
    fixture()
    await migrateSanctuaryAuthorityVault("remove")
    runtime.upsertRuntimeCredentialConfig.mockResolvedValue(undefined)
    await expect(migrateSanctuaryAuthorityVault("restore", { token: newToken, botId: "123", ownerUserId: "42", ownerChatId: "42" })).rejects.toThrow(/readback/u)
  })
  it.each([
    { token: oldToken, botId: "456", ownerUserId: "42", ownerChatId: "42" },
    { token: "invalid", botId: "123", ownerUserId: "42", ownerChatId: "42" },
    { token: newToken, botId: "123", ownerUserId: "41", ownerChatId: "42" },
    null,
  ])("refuses invalid rollback input %j without mutation", async (input) => {
    fixture()
    await expect(migrateSanctuaryAuthorityVault("restore", input)).rejects.toThrow(/identity/u)
    expect(runtime.upsertRuntimeCredentialConfig).not.toHaveBeenCalled()
  })
  it("refuses non-root execution and unknown commands", async () => {
    fixture()
    vi.mocked(process.getuid!).mockReturnValue(10001)
    await expect(migrateSanctuaryAuthorityVault("snapshot")).rejects.toThrow(/root/u)
    vi.mocked(process.getuid!).mockReturnValue(0)
    await expect(migrateSanctuaryAuthorityVault("other")).rejects.toThrow(/operation/u)
  })
  it("tolerates a missing machine item but never masks unavailable or invalid vault state", async () => {
    fixture()
    runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason: "missing" })
    expect(await migrateSanctuaryAuthorityVault("snapshot")).toMatchObject({ token: oldToken })
    for (const reason of ["unavailable", "invalid"]) {
      runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason })
      await expect(migrateSanctuaryAuthorityVault("remove")).rejects.toThrow(/unavailable/u)
    }
  })
  it("refuses inconsistent tokens, missing tokens and mismatched configured owners", async () => {
    fixture()
    for (const config of [
      { telegramBotToken: newToken }, { telegramAuthorizedUserId: "43" }, { telegramAuthorizedChatId: "43" },
    ]) {
      runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValue({ ok: true, config })
      await expect(migrateSanctuaryAuthorityVault("snapshot")).rejects.toThrow(/identity/u)
    }
    runtime.refreshMachineRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason: "missing" })
    runtime.refreshRuntimeCredentialConfig.mockResolvedValue({ ok: false, reason: "missing" })
    await expect(migrateSanctuaryAuthorityVault("snapshot")).rejects.toThrow(/identity/u)
  })
})

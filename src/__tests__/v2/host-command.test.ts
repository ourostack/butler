import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createHostCommands, printableReason, type HostCommandRequest } from "../../v2/host-command"

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

const request: HostCommandRequest = { command: { kind: "executable", executable: "/usr/bin/id", arguments: ["-u"] }, key: "ask-1" }
const receipt = (patch: Record<string, unknown> = {}) => ({ state: "executed", execution: "terminal", receipt: { payload: {
  state: "verified", exitCode: 0, signal: null, timedOut: false, outputOverflow: false, stdoutBytes: 2, stderrBytes: 0,
  stdoutExcerpt: "0\n", stderrExcerpt: "", errorCategory: null, verificationAfter: null, ...patch,
} } })

/** A root service that gives the statuses in turn, and the last one from then on. */
function fixture(statuses: unknown[] = [receipt()], filePath?: string) {
  if (!filePath) {
    roots.push(fs.mkdtempSync(path.join(os.tmpdir(), "host-command-")))
    filePath = path.join(roots.at(-1)!, "host-commands.json")
  }
  let clock = Date.parse("2026-09-16T22:00:00.000Z")
  let count = 0
  const port = {
    pins: { expectedTargetHost: "sanctuary" },
    refresh: vi.fn(async () => true),
    ownerMessage: vi.fn(() => ({ observationDigest: `sha256:${"a".repeat(64)}`, updateId: 10, userId: "42", chatId: "42", messageId: "110" }) as unknown),
    registerOnce: vi.fn(async (proposal: any, _requestKey: string) => ({
      registrationId: `hostreg-${++count}`, telegramMessageId: 500 + count, expiresAt: new Date(clock + 300_000).toISOString(),
      registration: { payload: { timeoutMs: proposal.timeoutMs, ownerUpdateId: 10, ownerChatId: "42", ownerMessageId: "110" } },
    })),
    status: vi.fn(async () => {
      const next = statuses.length > 1 ? statuses.shift() : statuses[0]
      if (next instanceof Error) throw next
      return next
    }),
    execute: vi.fn(async (_correlation: any) => undefined),
  }
  const commands = createHostCommands({ port: port as never, filePath, now: () => clock, lookAgainMs: 1, rootHangsMs: 200 })
  return { port, commands, filePath, later: (milliseconds: number) => { clock += milliseconds } }
}

describe("a command on the server, with the owner's yes", () => {
  it("shows the owner the exact command, waits, runs it once and gives the outcome for the same key ever after", async () => {
    const f = fixture([{ state: "committed" }, { state: "approved" }, { state: "permitted", execution: "running" }, receipt()])
    const answer = await f.commands.ask({ ...request, reason: "“disk” is full — très" })
    expect(answer).toEqual({
      key: "ask-1", decision: "approved", ran: true, exitCode: 0, signal: null, timedOut: false, stdout: "0\n", stderr: "", outputCut: false, verified: null,
      message: "The owner said yes and it ran without an error.",
    })
    expect(f.port.registerOnce).toHaveBeenCalledWith({
      targetHost: "sanctuary", targetResource: "host (why: \"disk\" is full - tres)", command: request.command,
      workingDirectoryProfile: "host.root.v1", environmentProfile: "host.clean.v1", timeoutMs: 60_000, verification: null,
      ownerObservation: { digest: `sha256:${"a".repeat(64)}`, updateId: 10, userId: "42", chatId: "42", messageId: "110" },
    }, expect.stringMatching(/^[a-f0-9]{64}$/u))
    expect(f.port.execute).toHaveBeenCalledExactlyOnceWith({
      registrationId: "hostreg-1", residentFriendId: "owner", relationshipProfileId: "sanctuary-owner", relationshipProfileVersion: 1,
      requestId: "telegram-update:10", sessionKey: "telegram:42", sessionEventId: "telegram-message:110",
      residentApprovalId: expect.stringMatching(/^v2-host-[a-f0-9]{64}$/u), stewardPolicy: null,
    })
    await expect(f.commands.ask({ ...request, reason: "“disk” is full — très" })).resolves.toEqual(answer)
    // Another process, such as the bridge after a restart, gives it too.
    const again = fixture([receipt()], f.filePath)
    await expect(again.commands.ask({ ...request, reason: "“disk” is full — très" })).resolves.toEqual(answer)
    expect(f.port.registerOnce).toHaveBeenCalledOnce()
    expect(again.port.registerOnce).not.toHaveBeenCalled()
    expect(fs.statSync(f.filePath).mode & 0o777).toBe(0o600)
    // The key can't lend its outcome to another command.
    await expect(again.commands.ask({ ...request, command: "reboot" })).resolves.toMatchObject({ decision: "invalid", ran: false, message: expect.stringContaining("already used") })
  })

  it("joins callers with the same key, and turns another ask away while one is open", async () => {
    const f = fixture([{ state: "committed" }])
    const first = f.commands.ask(request)
    const second = f.commands.ask(request)
    await vi.waitFor(() => expect(f.port.registerOnce).toHaveBeenCalledOnce())
    await expect(f.commands.ask({ command: "df -h  \nuptime\n" })).resolves.toMatchObject({ decision: "busy", ran: false, key: expect.stringMatching(/^[0-9a-f-]{36}$/u) })
    await expect(f.commands.ask({ ...request, timeoutMs: 5_000 })).resolves.toMatchObject({ decision: "invalid" })
    f.port.status.mockResolvedValue({ state: "denied" })
    f.commands.wake()
    await expect(first).resolves.toMatchObject({ decision: "denied", ran: false })
    expect(await second).toEqual(await first)
    expect(f.port.registerOnce).toHaveBeenCalledOnce()
    expect(f.port.execute).not.toHaveBeenCalled()
    // With that one done, shell lines go as a script, without the trailing spaces root refuses.
    await f.commands.ask({ command: "df -h  \nuptime\n", timeoutMs: 5_000 })
    expect(f.port.registerOnce.mock.lastCall![0]).toMatchObject({ targetResource: "host", timeoutMs: 5_000, command: { kind: "script", interpreter: "/bin/sh", arguments: [], script: "df -h\nuptime\n" } })
  })

  it.each([
    [{ state: "expired" }, "didn't answer within five minutes"],
    [{ state: "expired", decision: {} }, "ran out before the command could start"],
  ])("says when the question or the yes ran out", async (status, words) => {
    await expect(fixture([status]).commands.ask(request)).resolves.toMatchObject({ decision: "expired", ran: false, message: expect.stringContaining(words) })
  })

  it.each([
    [{ state: "failed", exitCode: 1, stderrExcerpt: "no", stderrBytes: 9_000 }, { exitCode: 1, outputCut: true, message: expect.stringContaining("ended with an error") }],
    [{ state: "failed", exitCode: null, signal: "SIGKILL", timedOut: true, stdoutBytes: 9_000 }, { timedOut: true, outputCut: true, message: expect.stringContaining("time was up") }],
    [{ state: "failed", errorCategory: "supervisor_failure", outputOverflow: true }, { ran: null, outputCut: true, uncertain: expect.stringContaining("supervisor_failure") }],
    [{ state: "ambiguous", verificationAfter: { matches: false } }, { ran: true, verified: false, uncertain: expect.stringContaining("isn't in the state") }],
    [{ verificationAfter: { matches: true } }, { ran: true, verified: true }],
  ])("tells how a command that ran ended: %j", async (patch, expected) => {
    const f = fixture([receipt(patch)])
    const verification = { path: "/boot/config/made-up.cfg", expectedStateDigest: `sha256:${"b".repeat(64)}` }
    await expect(f.commands.ask({ ...request, verification })).resolves.toMatchObject({ decision: "approved", ...expected })
    expect(f.port.registerOnce.mock.lastCall![0]).toMatchObject({ targetResource: verification.path, verification: { profile: "file.digest.v1", expectedStateDigest: verification.expectedStateDigest } })
  })

  it("asks nothing, and keeps nothing, when the ask can't reach the owner", async () => {
    const f = fixture()
    f.port.refresh.mockResolvedValueOnce(false)
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "unavailable", ran: false })
    f.port.ownerMessage.mockReturnValueOnce(null)
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "no_recent_owner_message", ran: false })
    f.port.registerOnce.mockRejectedValueOnce(Object.assign(new Error("refused"), { code: "request_failed" }))
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "unavailable", ran: false, message: expect.stringContaining("a yes on it does nothing") })
    for (const bad of [null, "id", {}, { command: "" }, { command: { kind: "executable", executable: "id", arguments: [] } }, { ...request, reason: 4 }, { ...request, timeoutMs: 1 }, { ...request, timeout: 5 }]) {
      await expect(f.commands.ask(bad)).resolves.toMatchObject({ decision: "invalid", ran: false })
    }
    expect(JSON.parse(fs.readFileSync(f.filePath, "utf8"))).toEqual({})
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "approved" })
  })

  it("asks root again after a lost answer, and leaves it to root that nothing runs twice", async () => {
    const f = fixture([new Error("socket closed"), { state: "approved" }, { state: "approved" }, receipt()])
    f.port.execute.mockRejectedValueOnce(new Error("socket closed"))
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: true })
    expect(f.port.execute.mock.calls[0]).toEqual(f.port.execute.mock.calls[1])
  })

  it("repeats exactly the same ask when root's answer to it is lost, also later and after a restart", async () => {
    const f = fixture()
    f.port.registerOnce.mockRejectedValueOnce(new Error("frontend socket closed"))
    f.port.refresh.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: true })
    expect(f.port.registerOnce).toHaveBeenCalledTimes(2)
    expect(f.port.registerOnce.mock.calls[1]).toEqual(f.port.registerOnce.mock.calls[0])

    const away = fixture()
    away.port.registerOnce.mockRejectedValue(new Error("frontend socket closed"))
    const cut = away.commands.ask(request)
    await vi.waitFor(() => expect(away.port.registerOnce).toHaveBeenCalled())
    away.later(300_000)
    await expect(cut).resolves.toMatchObject({ decision: "unavailable", ran: false, message: expect.stringContaining("never puts up a second") })
    // The owner's message is long gone, and a new one mustn't change what is asked.
    const back = fixture([receipt()], away.filePath)
    back.port.ownerMessage.mockReturnValue(null)
    await expect(back.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: true })
    expect(back.port.registerOnce.mock.calls).toEqual([away.port.registerOnce.mock.calls[0]])
  })

  it("doesn't say that nothing ran for a key whose earlier outcome is gone", async () => {
    const f = fixture()
    f.port.registerOnce.mockRejectedValueOnce(Object.assign(new Error("used"), { code: "request_key_used" }))
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "invalid", ran: null, uncertain: expect.stringContaining("may have run") })
  })

  it("runs nothing it couldn't write down, and gives the owner's answer even if it can't be kept", async () => {
    const f = fixture([{ state: "denied" }])
    const block = () => { fs.rmSync(f.filePath, { force: true }); fs.mkdirSync(f.filePath) }
    const give = f.port.registerOnce.getMockImplementation()!
    f.port.registerOnce.mockImplementationOnce(async (...input) => { block(); setTimeout(() => fs.rmdirSync(f.filePath), 20); return give(...input) })
    f.port.status.mockImplementationOnce(async () => { block(); return { state: "denied" } })
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "denied", ran: false })
    expect(f.port.registerOnce.mock.calls.length).toBeGreaterThan(1)
    expect(f.port.execute).not.toHaveBeenCalled()
  })

  it("says what is uncertain, and looks again when asked with the same key", async () => {
    const lost = fixture([{ state: "permitted", execution: "reconciliation_required" }])
    await expect(lost.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: null, uncertain: expect.stringContaining("can't say yet"), message: expect.stringContaining("never runs it twice") })
    lost.port.status.mockResolvedValue(receipt() as never)
    await expect(lost.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: true })
    expect(lost.port.execute).not.toHaveBeenCalled()

    const silent = fixture([new Error("down")])
    const answer = silent.commands.ask(request)
    await vi.waitFor(() => expect(silent.port.status).toHaveBeenCalled())
    silent.later(600_000)
    await expect(answer).resolves.toMatchObject({ decision: "unavailable", ran: null })
  })

  it("doesn't wait for ever for a root service that hangs", async () => {
    const f = fixture()
    const hang = () => new Promise<never>(() => undefined)
    f.port.refresh.mockImplementationOnce(hang)
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "unavailable", ran: false })
    f.port.status.mockImplementationOnce(hang)
    await expect(f.commands.ask(request)).resolves.toMatchObject({ decision: "approved", ran: true })
  })

  it("goes on after a restart with an open card, and drops what is over a week old", async () => {
    const before = fixture([{ state: "committed" }])
    const cut = before.commands.ask(request)
    await vi.waitFor(() => expect(before.port.status).toHaveBeenCalled())
    before.commands.stop()
    await expect(cut).resolves.toMatchObject({ decision: "unavailable", ran: false, message: expect.stringContaining("cut off") })

    const after = fixture([{ state: "approved" }, receipt()], before.filePath)
    after.commands.resume()
    await vi.waitFor(() => expect(JSON.parse(fs.readFileSync(after.filePath, "utf8"))["ask-1"].answer).toMatchObject({ ran: true }))
    expect(after.port.execute).toHaveBeenCalledOnce()
    expect(after.port.registerOnce).not.toHaveBeenCalled()
    after.commands.resume()
    expect(after.port.status).toHaveBeenCalledTimes(2)
    after.later(8 * 24 * 60 * 60 * 1_000)
    await after.commands.ask({ ...request, key: "ask-2" })
    expect(Object.keys(JSON.parse(fs.readFileSync(after.filePath, "utf8")))).toEqual(["ask-2"])
  })

  it("makes any reason fit root's card", () => {
    expect(printableReason("  l’été\n“ok” 🎬 ")).toBe("l'ete \"ok\" ?")
  })
})

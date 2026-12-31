import { describe, expect, it } from "vitest"
import { keepRunning, runCommand, until, type Command } from "../../v2/keep-running"
import { fakeRunner, settled } from "./fake-runner"

describe("keeping a program running", () => {
  it("starts it again after a pause that doubles up to a minute, and says why it ended", async () => {
    const { runner, started, said, pauses, pass } = fakeRunner()
    keepRunning("Telegram", async () => ["sense-telegram"], runner)
    for (let n = 0; n < 8; n++) { await settled(); started[n]!.end("exit code 2") }
    await settled()
    expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 60, 60].map((seconds) => seconds * 1_000))
    expect(said[0]).toBe("Telegram ended (exit code 2). Starting it again in 1 s")
    pass(60_000)
    started[8]!.end("SIGKILL")
    await settled()
    expect(pauses.at(-1)).toBe(1_000)
    expect(started).toHaveLength(10)
  })

  it("asks what to run each time, tries again when that fails, and leaves out what he doesn't use", async () => {
    const { runner, started, said } = fakeRunner()
    const answers: (() => Command | null)[] = [() => { throw new Error("no settings") }, () => ["one"], () => ["two"], () => null]
    const kept = keepRunning("it", async () => answers.shift()!(), runner)
    kept.restart()
    await settled()
    expect(said).toEqual(["it ended (no settings). Starting it again in 1 s"])
    kept.restart()
    await settled()
    started[1]!.end("exit code 0")
    await settled()
    expect(started.map(({ command }) => command)).toEqual([["one"], ["two"]])
    await kept.stop("SIGTERM")
  })

  it("stops for good, also while it waits to start", async () => {
    const { runner, started } = fakeRunner()
    const kept = keepRunning("it", async () => ["one"], runner)
    await settled()
    await kept.stop("SIGTERM")
    await settled()
    expect(started.map(({ signals }) => signals)).toEqual([["SIGTERM"]])

    let ready!: (command: Command) => void
    const waiting = keepRunning("it", () => new Promise((resolve) => { ready = resolve }), runner)
    await waiting.stop("SIGTERM")
    ready(["two"])
    await settled()
    expect(started).toHaveLength(1)
  })

  it("looks until there is something, whatever goes wrong meanwhile", async () => {
    const { runner, pauses } = fakeRunner()
    const found = [() => { throw new Error("not yet") }, () => false, () => "here"]
    expect(await until(() => found.shift()!(), runner, 7)).toBe("here")
    expect(pauses).toEqual([7, 7])
  })
})

describe("running a program", () => {
  it("says how it ended, and stops it when told", async () => {
    expect(await runCommand([process.execPath, "-e", "process.exit(process.env.CODE)"], { CODE: "3" }).ended).toEqual({ code: 3, how: "exit code 3" })
    const running = runCommand([process.execPath, "-e", "setInterval(() => {}, 1000)"], {})
    running.stop("SIGKILL")
    expect(await running.ended).toEqual({ code: null, how: "SIGKILL" })
    expect(await runCommand(["/no/such/program"], {}).ended).toEqual({ code: null, how: "spawn /no/such/program ENOENT" })
  })
})

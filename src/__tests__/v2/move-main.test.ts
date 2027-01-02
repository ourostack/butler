import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const refresh = vi.hoisted(() => vi.fn())
vi.mock("@harness/heart/runtime-credentials", async (original) => ({ ...await original<object>(), refreshMachineRuntimeCredentialConfig: refresh }))

import { machineConfig, runMove, runProgram } from "../../v2/move-main"
import { depsFor, makeHome, put } from "./made-up-home"

let home: string
let said: string
let failed: string
const run = (...argv: string[]) => { said = ""; failed = ""; return runMove(argv, (text) => { said += text }, (text) => { failed += text }, depsFor(path.join(home, "AgentBundles/butler.ouro"))) }
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "butler-move-main-")))
  vi.stubEnv("HOME", home)
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); refresh.mockReset(); fs.rmSync(home, { recursive: true, force: true }) })

it("moves the one Butler in this home there and back, and says where he stands", async () => {
  makeHome(home)
  expect(await run("to-v2")).toBe(0)
  expect(JSON.parse(said)).toMatchObject({ state: "v2", backup: path.join(home, ".ouro-cli/v2/before") })
  expect(await run("status")).toBe(0)
  expect(JSON.parse(said)).toMatchObject({ state: "v2", looksLikeV2: true })
  expect(await run("back-to-v1")).toBe(0)
  expect(JSON.parse(said).state).toBe("v1")
})

it("says what to do when it can't", async () => {
  expect(await run()).toBe(2)
  expect(await run("constructor")).toBe(2)
  expect(await run("to-v2", "now")).toBe(2)
  expect(failed).toContain("to-v2|back-to-v1|status")
  expect(await run("to-v2")).toBe(1)
  expect(failed).toContain("no Butler to move")
  const bundle = makeHome(home)
  put(bundle, "agent.json", "{")
  expect(await run("to-v2")).toBe(1)
  expect(failed).toContain("Run the same command again")
})

it("reaches for the real programs when it isn't given others", async () => {
  const bundle = makeHome(home)
  for (const args of [["init", "-q"], ["remote", "add", "origin", "git@github.invalid:made-up/butler.git"]]) runProgram("git", ["-C", bundle, ...args])
  refresh.mockResolvedValue({ ok: true, config: {} })
  vi.stubEnv("PATH", `${path.dirname(process.execPath)}:/usr/bin:/bin`)
  failed = ""
  expect(await runMove(["to-v2"], () => undefined, (text) => { failed += text })).toBe(1)
  expect(failed).toContain("ouro-v2 migrate-arc did not work")
})

it("runs a program and says when it can't be started", () => {
  expect(runProgram(process.execPath, ["-e", "console.log(1);console.error(2);process.exitCode=3"])).toEqual({ status: 3, stdout: "1\n", stderr: "2\n" })
  expect(runProgram("no-such-program", [])).toMatchObject({ status: null, stderr: expect.stringContaining("ENOENT") })
})

it("reads this machine's part of his vault as his own processes do", async () => {
  refresh.mockResolvedValueOnce({ ok: true, config: { a2a: {} } }).mockResolvedValueOnce({ ok: false, reason: "missing", error: "none" }).mockResolvedValueOnce({ ok: false, reason: "unavailable", error: "away" })
  put(home, ".ouro-cli/machine.json", { schemaVersion: 1, machineId: "made-up", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z", hostnameAliases: [] })
  expect(await machineConfig("butler")).toEqual({ a2a: {} })
  expect(refresh).toHaveBeenCalledWith("butler", "made-up")
  expect(await machineConfig("butler")).toEqual({})
  await expect(machineConfig("butler")).rejects.toThrow("away")
})

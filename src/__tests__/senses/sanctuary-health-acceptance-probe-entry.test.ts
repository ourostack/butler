import { afterEach, describe, expect, it, vi } from "vitest"
import { SANCTUARY_HEALTH_ACCEPTANCE_PROBE_USAGE } from "../../senses/sanctuary-health-acceptance-probe"

const start = vi.hoisted(() => vi.fn())
vi.mock("../../senses/sanctuary-health-acceptance-probe", async (original) => ({ ...await original<object>(), startSanctuaryHealthAcceptanceProbeCli: start }))

describe("the health probe's entry", () => {
  const argv = process.argv
  afterEach(() => { process.argv = argv; process.exitCode = undefined; vi.restoreAllMocks(); start.mockReset(); vi.resetModules() })
  const run = async (...args: string[]) => {
    process.argv = ["node", "entry", ...args]
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    await import("../../senses/sanctuary-health-acceptance-probe-entry")
    return stderr.mock.calls.map(([text]) => String(text)).join("")
  }

  it.each([[[], "missing-mode"], [["nonsense"], "usage"]])("given %j, says how to call it and starts nothing", async (args, code) => {
    expect(await run(...args)).toContain(`${SANCTUARY_HEALTH_ACCEPTANCE_PROBE_USAGE}\ncode: ${code}\n`)
    expect(process.exitCode).toBe(1)
    expect(start).not.toHaveBeenCalled()
  })

  it("hands a step to the probe", async () => {
    await run("run", "--label", "x")
    expect(start).toHaveBeenCalledWith(["run", "--label", "x"], expect.anything())
  })
})

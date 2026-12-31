import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { notInstalledMessage } from "../../products/butler-not-installed"

const DAEMON = ["node", "/opt/ouro/dist/heart/daemon/daemon-entry.js", "--package-managed-agent", "butler"]

describe("starting his container without the installer", () => {
  let root: string
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "butler-bare-")) })
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }) })

  it("says where to start when his files were never made", () => {
    // Docker makes the folder it mounts, so an empty one is still not an install.
    fs.mkdirSync(path.join(root, "butler.ouro"))
    expect(notInstalledMessage(DAEMON, () => root)).toContain("https://ouroboros.bot/butler/guide/")
    expect(notInstalledMessage(["node", "/opt/ouro/dist/v2/start.js", "--package-managed-agent", "butler"], () => root)).toContain("https://ouroboros.bot/butler/guide/")
  })

  it("says nothing on a server that has him, or in any other program", () => {
    expect(notInstalledMessage(["node", "/opt/ouro/dist/heart/daemon/ouro-entry.js", "check"], () => root)).toBeNull()
    expect(notInstalledMessage(["node", "/x/daemon-entry.js"], () => root)).toBeNull()
    expect(notInstalledMessage(["node"], () => root)).toBeNull()
    for (const name of ["butler", "sanctuary"]) {
      fs.mkdirSync(path.join(root, `${name}.ouro`), { recursive: true })
      fs.writeFileSync(path.join(root, `${name}.ouro/agent.json`), "{}")
      expect(notInstalledMessage(DAEMON, () => root)).toBeNull()
      // Files he may not read are not the same as no files.
      fs.chmodSync(path.join(root, `${name}.ouro`), 0)
      expect(notInstalledMessage(DAEMON, () => root)).toBeNull()
      fs.chmodSync(path.join(root, `${name}.ouro`), 0o700)
      fs.rmSync(path.join(root, `${name}.ouro`), { recursive: true })
    }
  })

  it("loads him from the folder his bundles are in", async () => {
    fs.mkdirSync(path.join(root, "AgentBundles", "butler.ouro"), { recursive: true })
    fs.writeFileSync(path.join(root, "AgentBundles", "butler.ouro", "agent.json"), "{}")
    vi.stubEnv("HOME", root)
    const argv = process.argv
    const exit = vi.spyOn(process, "exit").mockImplementation(() => { throw new Error("exited") })
    process.argv = DAEMON
    try {
      vi.resetModules()
      expect((await import("../../products/butler")).product.id).toBe("butler")
      expect(exit).not.toHaveBeenCalled()
    } finally { process.argv = argv; exit.mockRestore(); vi.unstubAllEnvs(); vi.resetModules() }
  })
})

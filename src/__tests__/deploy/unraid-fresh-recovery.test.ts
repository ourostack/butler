import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"

const root = path.resolve(__dirname, "../../..")
const upgrade = fs.readFileSync(path.join(root, "deploy/unraid/sanctuary-butler-upgrade.mjs"), "utf8")
const installer = fs.readFileSync(path.join(root, "deploy/unraid/install.sh"), "utf8")
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from), end = text.indexOf(to, start)
  if (start < 0 || end < 0) throw new Error(`missing ${start < 0 ? from : to}`)
  return text.slice(start, end)
}

function failedInstall(fault: "retire" | "supervisor") {
  let journal = false, active = false, container = false
  const calls: string[] = [], lines: string[] = []
  const context = {
    ROOT: "/authority", JOURNAL: "/journal", CONTAINER: "ouro-butler", REAPER_PAUSED: true,
    say: () => {}, ok: () => {}, console: { log: (line: string) => lines.push(line) },
    fail: (message: string) => { throw new Error(message) },
    existsSync: (file: string) => file === "/journal" ? journal : file === "/authority/active.json" ? active : true,
    statSync: () => ({ size: 1 }),
    readFileSync: (file: string) => JSON.stringify(file.endsWith("bundle-meta.json") ? { runtimeVersion: "1.0.0" } : { packageDigest: "digest" }),
    installedRequest: () => ({ predecessorContract: "none" }),
    targetHasVaultFix: () => true, imageId: () => "target-image", image: () => "image",
    containerExists: () => container,
    jellyfinState: () => null, policyState: () => null, unchanged: () => true,
    pauseCgroupReaper: () => {}, resumeCgroupReaper: () => {}, killLeakedGateway: () => {},
    sh: (command: string) => { if (command === "/bin/mv") journal = false },
    tx: (op: string) => {
      calls.push(op)
      if (op === "prepare") journal = true
      if (op === "authority-activate") active = true
      if (op === "authority-retire") {
        if (fault === "retire" || !journal) throw new Error("retirement failed")
        active = false
      }
      if (op === "authority-restore" && !journal) throw new Error("journal missing")
      if (op === "rollback") {
        if (active) throw new Error("authority still active")
        journal = false
      }
    },
    recreateResident: () => { container = true }, migrateBundle: () => {},
    waitHealthy: () => { if (fault === "retire") throw new Error("health failed") },
    enableResidentAutostart: () => {},
    installGatewaySupervisor: () => { if (fault === "supervisor") throw new Error("crontab failed") },
    docker: () => { container = false },
    autoRollback: () => { throw new Error("unexpected predecessor rollback") },
  }
  const functions = between(upgrade, "function finalizeStable()", "// Kill any leaked authority host process")
    + between(upgrade, "function freshRollback()", "function autoRollback(")
  let error = ""
  try { runInNewContext(`${functions}\ninstall("1.0.0")`, context) } catch (e) { error = (e as Error).message }
  return { calls, output: [...lines, error].join("\n"), journal, active, container }
}

describe("recovery after a failed first install", () => {
  it("reports a failed retirement as an incomplete undo and names a safe next step", () => {
    const result = failedInstall("retire")
    expect(result.calls).toEqual(["prepare", "authority-install", "authority-activate", "authority-retire", "authority-restore", "rollback"])
    expect(result.journal).toBe(true)
    expect(result.output).toContain("authority-retire: retirement failed")
    expect(result.output).not.toMatch(/rollback complete|fresh install rolled back/u)
    expect(result.output).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
    expect(result.output).toMatch(/keep.*files/iu)
  })

  it("reports a supervisor failure after a healthy start without claiming the undo succeeded", () => {
    const result = failedInstall("supervisor")
    expect(result.output).toContain("crontab failed")
    expect(result.active).toBe(true)
    expect(result.container).toBe(false)
    expect(result.output).not.toMatch(/rollback complete|fresh install rolled back/u)
    expect(result.output).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
    expect(result.output).toMatch(/keep.*files/iu)
  })

  it("stops at a pending journal before asking questions, without changing files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-pending-"))
    try {
      const journal = path.join(dir, "docker-man-template-transaction.json")
      fs.writeFileSync(journal, "keep")
      const check = between(installer, 'if test -n "$UPDATE"; then\n  docker container inspect', '\nif test -z "$VERSION"; then')
      const script = `set -euo pipefail
UPDATE="" CONTAINER=ouro-butler AUTHORITY="${dir}" BUNDLE="${dir}" JOURNAL="${journal}"
docker() { return 1; }
check_json() { :; }
ok() { :; }
die() { echo "$*"; exit 1; }
${check}
echo "QUESTION ASKED"`
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(result.stdout).toMatch(/pending/u)
      expect(result.stdout).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
      expect(result.stdout).not.toContain("QUESTION ASKED")
      expect(fs.readFileSync(journal, "utf8")).toBe("keep")
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})

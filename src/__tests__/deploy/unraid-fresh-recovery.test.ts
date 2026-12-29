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

function failedInstall(fault: "health" | "prepare" | "retire" | "remove" | "supervisor" | "active") {
  let journal = false, active = false, container = false, retired = false
  const calls: string[] = [], lines: string[] = []
  const context = {
    ROOT: "/authority", JOURNAL: "/journal", CONTAINER: "ouro-butler", REAPER_PAUSED: true,
    GATEWAY_SUPERVISOR: "/supervisor", GATEWAY_SUPERVISOR_SH: "supervisor",
    GATEWAY_WATCHDOG: "/watchdog", GATEWAY_WATCHDOG_SH: "watchdog",
    UNRAID_STOP_HOOK: "/stop", UNRAID_STOP_HOOK_SH: "stop", WATCHDOG_CRON: "watchdog cron",
    say: () => {}, ok: () => {}, console: { log: (line: string) => lines.push(line) },
    fail: (message: string) => { throw new Error(message) },
    existsSync: (file: string) => file === "/journal" ? journal : file === "/authority/active.json" ? active : true,
    statSync: () => ({ size: 1 }),
    readFileSync: (file: string) => file === "/boot/config/go" ? "#!/bin/sh\n" : JSON.stringify(file.endsWith("bundle-meta.json") ? { runtimeVersion: "1.0.0" } : { packageDigest: "digest" }),
    writeFileSync: () => {}, chmodSync: () => {}, keepOwnersStopScript: () => false,
    installedRequest: () => ({ predecessorContract: "none" }),
    targetHasVaultFix: () => true, imageId: () => "target-image", image: () => "image",
    containerExists: () => container,
    jellyfinState: () => null, policyState: () => null, unchanged: () => true,
    pauseCgroupReaper: () => {}, resumeCgroupReaper: () => {}, killLeakedGateway: () => {},
    sh: (command: string, args: string[]) => {
      if (command === "/bin/mv") journal = false
      if (fault === "supervisor" && command === "/bin/sh" && args[1]?.includes("crontab -l")) throw new Error("crontab failed")
    },
    tx: (op: string) => {
      calls.push(op)
      if (op === "prepare") {
        if (fault === "prepare") throw new Error("prepare failed")
        journal = true
      }
      if (op === "authority-activate") active = true
      if (op === "authority-retire") {
        if (fault === "retire" || !journal) throw new Error("retirement failed")
        if (fault !== "active") active = false
        retired = true
      }
      if (op === "authority-restore" && (!journal || !retired)) throw new Error("retirement incomplete")
      if (op === "rollback") {
        if (active && fault !== "active") throw new Error("authority still active")
        journal = false
      }
    },
    recreateResident: () => { container = true }, migrateBundle: () => {},
    waitHealthy: () => { if (fault !== "supervisor") throw new Error("health failed") },
    enableResidentAutostart: () => {},
    docker: () => { if (fault === "remove") throw new Error("remove failed"); container = false },
    autoRollback: () => { throw new Error("unexpected predecessor rollback") },
  }
  const functions = between(upgrade, "function installGatewaySupervisor()", "// Kill any leaked authority host process")
    + between(upgrade, "function freshRollback()", "function autoRollback(")
  let error = ""
  try { runInNewContext(`${functions}\ninstall("1.0.0")`, context) } catch (e) { error = (e as Error).message }
  return { calls, output: [...lines, error].join("\n"), journal, active, container }
}

describe("recovery after a failed first install", () => {
  it("still reports a completed undo when every step succeeds", () => {
    const result = failedInstall("health")
    expect(result.journal).toBe(false)
    expect(result.active).toBe(false)
    expect(result.container).toBe(false)
    expect(result.output).toContain("fresh install rolled back")
    expect(result.output).not.toContain("--uninstall")
  })

  it("doesn't send the owner to uninstall when the install failed before it had made anything", () => {
    const result = failedInstall("prepare")
    expect(result).toMatchObject({ journal: false, active: false, container: false })
    expect(result.output).toContain("prepare failed")
    expect(result.output).toContain("fresh install rolled back")
    expect(result.output).not.toMatch(/--uninstall|incomplete|did not finish/u)
  })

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

  it("reports an incomplete undo if removing the container fails", () => {
    const result = failedInstall("remove")
    expect(result.container).toBe(true)
    expect(result.output).toContain("remove ouro-butler: remove failed")
    expect(result.output).not.toMatch(/rollback complete|fresh install rolled back/u)
    expect(result.output).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
  })

  it("does not claim success if authority state remains despite completed steps", () => {
    const result = failedInstall("active")
    expect(result.journal).toBe(false)
    expect(result.active).toBe(true)
    expect(result.output).not.toMatch(/rollback complete|fresh install rolled back/u)
    expect(result.output).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
  })

  it("stops at a pending journal before asking questions, without changing files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-pending-"))
    try {
      const journal = path.join(dir, "docker-man-template-transaction.json")
      fs.writeFileSync(journal, "keep")
      const check = between(installer, "# A pending transaction needs attention", '\nif test -n "$MEDIA"; then')
        + between(installer, 'if test -n "$UPDATE"; then\n  docker container inspect', '\nif test -z "$VERSION"; then')
      const safeCheck = check
        .replace("JOURNAL=/boot/config/custom/ouro-butler/docker-man-template-transaction.json", `JOURNAL="${journal}"`)
      const script = `set -euo pipefail
UPDATE="" UNINSTALL="" CONTAINER=ouro-butler AUTHORITY="${dir}" BUNDLE="${dir}"
docker() { return 1; }
check_json() { :; }
ok() { :; }
die() { echo "$*"; exit 1; }
${safeCheck}
echo "QUESTION ASKED"`
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" })
      expect(result.status).toBe(1)
      expect(result.stdout).toMatch(/pending/u)
      expect(result.stdout).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
      expect(result.stdout).not.toContain("QUESTION ASKED")
      expect(fs.readFileSync(journal, "utf8")).toBe("keep")
      const updating = spawnSync("bash", ["-c", script.replace('UPDATE=""', 'UPDATE=1')], { encoding: "utf8" })
      expect(updating.status).toBe(1)
      expect(updating.stdout).toMatch(/update.*seek help/u)
      expect(updating.stdout).not.toContain("QUESTION ASKED")
      expect(installer.indexOf("# A pending transaction needs attention")).toBeLessThan(installer.indexOf('ask OWNER_NAME'))
      expect(installer.indexOf("# A pending transaction needs attention")).toBeLessThan(installer.indexOf('if test -n "$MEDIA"; then'))
      const uninstall = spawnSync("bash", ["-c", script.replace('UNINSTALL=""', 'UNINSTALL=1')], { encoding: "utf8" })
      expect(uninstall.status).toBe(0)
      expect(upgrade).toContain('const JOURNAL = "/boot/config/custom/ouro-butler/docker-man-template-transaction.json"')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it("still refuses an existing Butler and gives the previously stranded first install a way out", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-existing-"))
    try {
      const check = (between(installer, "# A pending transaction needs attention", '\nif test -n "$MEDIA"; then')
        + between(installer, 'if test -n "$UPDATE"; then\n  docker container inspect', '\nif test -z "$VERSION"; then'))
        .replace("JOURNAL=/boot/config/custom/ouro-butler/docker-man-template-transaction.json", `JOURNAL="${dir}/journal"`)
      const script = `set -euo pipefail
UPDATE="" UNINSTALL="" CONTAINER=ouro-butler AUTHORITY="${dir}" BUNDLE="${dir}"
docker() { test "\${EXISTS:-}" = yes; }
check_json() { :; }
ok() { :; }
die() { echo "$*"; exit 1; }
${check}
echo "QUESTION ASKED"`
      fs.writeFileSync(path.join(dir, "active.json"), "keep")
      const active = spawnSync("bash", ["-c", script], { encoding: "utf8" })
      expect(active.status).toBe(1)
      expect(active.stdout).toContain("a Butler is already installed")
      expect(active.stdout).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
      expect(active.stdout).toMatch(/keep.*files/u)
      expect(active.stdout).not.toContain("QUESTION ASKED")
      expect(fs.readFileSync(path.join(dir, "active.json"), "utf8")).toBe("keep")
      const running = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, EXISTS: "yes" } })
      expect(running.status).toBe(1)
      expect(running.stdout).toContain("container already exists")
      expect(running.stdout).toContain("bash /tmp/ouro-butler-install.sh --uninstall")
      expect(running.stdout).not.toContain("QUESTION ASKED")
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
})

import { execFile, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { describe, expect, it } from "vitest"
import { TEST_HOUSE } from "../fixtures/sanctuary-house"

const ROOT = path.resolve(__dirname, "../../..")
const INSTALLER = path.join(ROOT, "deploy/unraid/install.sh")
const source = fs.readFileSync(INSTALLER, "utf8")

describe("Unraid first-install script", () => {
  it("is valid bash and executable", () => {
    const check = spawnSync("bash", ["-n", INSTALLER], { encoding: "utf8" })
    expect(check.status, check.stderr).toBe(0)
    expect(fs.statSync(INSTALLER).mode & 0o111).not.toBe(0)
  })

  it("prints its header for --help and rejects unknown options before touching the host", () => {
    const help = spawnSync("bash", [INSTALLER, "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain("Ouro Butler installer for Unraid 7.2 or newer.")
    expect(help.stdout).toContain("--vault-server <url>")
    expect(help.stdout).not.toContain("set -euo pipefail")
    const unknown = spawnSync("bash", [INSTALLER, "--frobnicate"], { encoding: "utf8" })
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain("unknown option --frobnicate")
  })

  it("names the Butler from the image it pulled, with sanctuary for an image that says neither", () => {
    const start = source.indexOf("AGENT=$(docker image inspect")
    const end = source.indexOf("esac", start) + 4
    expect(start).toBeGreaterThan(-1)
    const derive = source.slice(start, end)
    expect(source.slice(0, start)).toContain('docker pull "$IMAGE"')
    for (const [entrypoint, name] of [
      ['["node","/opt/ouro/dist/heart/daemon/daemon-entry.js","--package-managed-agent","butler"]', "butler"],
      ['["node","/opt/ouro/dist/heart/daemon/daemon-entry.js","--package-managed-agent","sanctuary"]', "sanctuary"],
      ['["node","/opt/ouro/dist/heart/daemon/daemon-entry.js","--package-managed-agent","other"]', "sanctuary"],
      ['["node","/opt/ouro/dist/heart/daemon/daemon-entry.js"]', "sanctuary"],
    ]) {
      const script = `set -euo pipefail\nIMAGE=img\ndie() { echo "$*" >&2; exit 1; }\ndocker() { printf '%s\\n' ${JSON.stringify(entrypoint)}; }\n${derive}\nprintf '%s' "$AGENT"`
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" })
      expect(result.stdout, result.stderr).toBe(name)
    }
    // The host folders keep their names whatever the image says; only the container side follows it.
    expect(source).toContain('dst=/home/ouro/AgentBundles/$AGENT.ouro')
    expect(source).toContain("MACHINE_ID=sanctuary")
  })

  it("keeps his vault on this server, closed to everyone else and to new accounts", () => {
    expect(source).toContain("ROCKET_ADDRESS=127.0.0.1")
    expect(source).toMatch(/VAULT_IMAGE=vaultwarden\/server:\S+@sha256:[0-9a-f]{64}\n/u)
    const create = source.indexOf("start_vault true")
    expect(source.indexOf("vault create --agent \"$AGENT\" --email butler@butler.invalid")).toBeGreaterThan(create)
    expect(source.indexOf("start_vault false || die", create)).toBeGreaterThan(create)
    expect(source).not.toContain("vault.ouro.bot")
  })

  it("connects the media apps that answer, and says why one doesn't", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "butler-media-"))
    const bundle = path.join(root, "bundle")
    fs.mkdirSync(path.join(bundle, "mcp"), { recursive: true })
    fs.writeFileSync(path.join(bundle, "agent.json"), JSON.stringify({ version: 2, mcpServers: { other: { command: "x" } } }))
    fs.writeFileSync(path.join(bundle, "mcp/media-credentials.json"), JSON.stringify({ jellyfin: { url: "http://kept", apiKey: "kept" } }))
    const server = http.createServer((request, response) => {
      const good = request.headers["x-api-key"] === "right-key" && request.url === "/api/v3/system/status"
      response.writeHead(good ? 200 : 401, { "content-type": "application/json" }).end("{}")
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // The media part of the script on its own, with its questions answered from a list instead of a terminal.
    const start = source.indexOf('if test -n "$MEDIA"; then')
    const part = source.slice(start, source.indexOf('if test -n "$UNINSTALL"; then', start))
    const helpers = `set -euo pipefail\nMEDIA=1 CONTAINER=ouro-butler BUNDLE="${bundle}" TTY=/dev/stdout\nsay() { echo "== $*"; }\nok() { echo "ok $*"; }\ndie() { echo "STOPPED: $*"; exit 1; }
write_butler_file() { cat > "$1.tmp" && mv "$1.tmp" "$1"; }
docker() { case "$1" in inspect) echo /home/ouro/.ouro-cli; echo /home/ouro/AgentBundles/butler.ouro ;; restart) echo "restarted $2" >&2 ;; esac; }
N=0; answer() { N=$((N + 1)); printf -v "$1" '%s' "\${ANSWERS[$N]-}"; }
ask() { echo "$2"; answer "$1"; }
ask_secret() { answer "$1"; }\n`
    const run = (answers: string[]) => new Promise<string>((resolve) => {
      execFile("bash", ["-c", `${helpers}ANSWERS=(unused ${answers.map((a) => `'${a}'`).join(" ")})\n${part}`], (_error, stdout, stderr) => resolve(stdout + stderr))
    })
    try {
      const nothing = await run(["", "", "", "", ""])
      expect(nothing).toContain("Nothing changed.")
      expect(nothing).not.toContain("restarted")
      const output = await run(["sonarr.local", url, "wrong-key", `${url}/`, "right-key", "http://127.0.0.1:1", "k", "", "", "", ""])
      expect(output).toContain("needs to start with http://")
      expect(output).toContain("Sonarr: it refused that key")
      expect(output).toContain("ok Sonarr is connected")
      expect(output).toMatch(/Radarr: nothing answered there/u)
      expect(output).toContain("now http://kept")
      expect(output).toContain("restarted ouro-butler")
      expect(output).not.toContain("right-key")
      expect(JSON.parse(fs.readFileSync(path.join(bundle, "mcp/media-credentials.json"), "utf8"))).toEqual({ jellyfin: { url: "http://kept", apiKey: "kept" }, sonarr: { url, apiKey: "right-key" } })
      expect(JSON.parse(fs.readFileSync(path.join(bundle, "agent.json"), "utf8"))).toEqual({ version: 2, mcpServers: { other: { command: "x" }, media: { command: "node", args: ["/home/ouro/AgentBundles/butler.ouro/mcp/media-mcp.mjs"] } } })
    } finally {
      server.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

  it("never puts a secret on a command line", () => {
    expect(source).toContain("stty -echo")
    expect(source).toContain('printf \'%s\' "$ANTHROPIC_KEY" | ouro_stdin auth --agent "$AGENT" --provider anthropic --api-key-file /dev/stdin')
    expect(source).toContain('--scope machine --value-file /dev/stdin')
    expect(source).toContain('TOKEN="$BOT_TOKEN" node -e')
    for (const secret of ["ANTHROPIC_KEY", "BOT_TOKEN"]) {
      const uses = source.split("\n").filter((line) => line.includes(`$${secret}`) || line.includes(`\${${secret}`))
      for (const line of uses) expect(line, line).not.toMatch(/--value\s+"|--api-key\s+"|curl /u)
    }
    expect(source).toContain("unset ANTHROPIC_KEY")
    expect(source).toContain("unset BOT_TOKEN")
  })

  it("installs through the upgrade script's fresh contract and the root authority", () => {
    expect(source).toContain('"${UPGRADE[@]}" preflight "$VERSION" --fresh')
    expect(source).toContain('"${UPGRADE[@]}" prepare "$VERSION" --fresh --owner-id "$OWNER_ID"')
    expect(source).toContain('run_detached "$LOG" install "$VERSION" || die')
    expect(source).toContain('setsid nohup "${UPGRADE[@]}" "$@" > "$log" 2>&1 < /dev/null &')
    expect(source).toContain('"${UPGRADE[@]}" verify')
    expect(source).toContain('install -d -m 0700 -o 0 -g 0 "$AUTHORITY"')
  })

  it("creates Unraid keys with the Butler's read-only set, plus Docker update for the write key", () => {
    expect(source).toContain('READ_PERMISSIONS="ARRAY:READ_ANY,DASHBOARD:READ_ANY,DISK:READ_ANY,DOCKER:READ_ANY,INFO:READ_ANY,LOGS:READ_ANY,NOTIFICATIONS:READ_ANY,SHARE:READ_ANY,VARS:READ_ANY"')
    expect(source).toContain('create_unraid_key "Butler RO $STAMP" "$READ_PERMISSIONS" unraidReadApiKey')
    expect(source).toContain('create_unraid_key "Butler RW $STAMP" "$READ_PERMISSIONS,DOCKER:UPDATE_ANY" unraidWriteApiKey')
    expect(source).toContain("--key unraidGraphqlUrl --scope machine")
    // Unraid 7.2.3's CLI rejects --permissions alone with "Invalid data structure" (checked on a live host 2026-10-29).
    expect(source).toContain('unraid-api apikey --create --name "$1" --roles GUEST --permissions "$2"')
  })

  it("writes a generic house description from the owner's answers and names no particular household", () => {
    expect(source).toContain('write_butler_file "$BUNDLE/house/house.json"')
    expect(source).toContain('write_butler_file "$BUNDLE/house/HOUSE.md"')
    expect(source).not.toMatch(/calibre|PocketBook/iu)
    // No hard-coded Telegram bot or chat id: those come from the owner at install time.
    expect(source).not.toMatch(/\b\d{9,10}\b/u)
    expect(source).not.toContain(TEST_HOUSE.ownerName)
    expect(source).not.toContain(TEST_HOUSE.householdName)
  })

  it("updates an installed Butler with the new image's own upgrade tool, and reports one that did not finish", () => {
    const start = source.indexOf('if test -n "$UPDATE"; then\n  say "2.')
    const block = source.slice(start, source.indexOf("\nfi\n", start) + 4)
    const run = (upgrade: number, verify: number) => spawnSync("bash", ["-c", `set -euo pipefail
UPDATE=1 VERSION=0.2.0-alpha.3 IMAGE=img STAGE=/stage VAULT_DATA=/no-vault-here
say() { echo "say $*"; }; die() { echo "die $*"; exit 1; }
docker() { echo "docker $*" >&2; }; install() { echo "install $*"; }
stage_from_image() { echo "stage $*"; }; run_detached() { echo "detached $*"; return ${upgrade}; }
tool() { echo "tool $*"; return ${verify}; }; UPGRADE=(tool)
${block}
echo "went on to install"`], { encoding: "utf8" })
    const good = run(0, 0)
    expect(good.status, good.stderr).toBe(0)
    expect(good.stdout).toMatch(/stage sanctuary-butler-upgrade\.mjs\ndetached \S+ upgrade 0\.2\.0-alpha\.3 --no-gate\ntool verify\nsay done\n/u)
    expect(good.stdout).not.toContain("went on to install")
    expect(run(1, 0).stdout).toContain("die the update did not finish")
    expect(run(0, 1).stdout).toContain("verify found a problem")
    expect(source).toContain('die "no installed Butler to update; run this without --update to install one"')
  })

  describe("--uninstall", () => {
    const start = source.indexOf('if test -n "$UNINSTALL"; then\n')
    const block = source.slice(start, source.indexOf("\nfi\n", start) + 4)
    const OURS = "Butler RO 20261223120000"

    // A pretend server: the block runs unchanged except that its absolute paths start in a temporary folder.
    function uninstall(answers: string, options: { stop?: string; keyFails?: boolean; upgrading?: boolean } = {}) {
      const host = fs.mkdtempSync(path.join(os.tmpdir(), "butler-uninstall-"))
      const put = (file: string, body = "x") => {
        fs.mkdirSync(path.dirname(path.join(host, file)), { recursive: true })
        fs.writeFileSync(path.join(host, file), body)
      }
      put("boot/config/go", [
        "#!/bin/bash",
        "/bin/bash /boot/config/custom/ouro-events/bootstrap-spool.sh --mount",
        "/usr/local/sbin/emhttp",
        "setsid /bin/sh /boot/config/custom/ouro-authority/gateway-supervisor.sh >/dev/null 2>&1 & # ouro-authority-gateway",
        '(crontab -l; echo "*/2 * * * * /bin/sh /boot/config/custom/ouro-authority/gateway-keeper-watchdog.sh") | crontab -',
        "echo the owner's own line", "",
      ].join("\n"))
      put("boot/config/stop", options.stop ?? "#!/bin/bash\n# Ouro authority stop hook (run by Unraid)\n")
      put("var/lib/docker/unraid-autostart", "jellyfin 5\nouro-butler 0\nouro-butler-friend 3\n")
      put("crontab", "0 4 * * * the owner's own job\n*/2 * * * * /bin/sh gateway-keeper-watchdog.sh\n")
      put("boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml")
      put("boot/config/plugins/dockerMan/templates-user/my-jellyfin.xml")
      for (const [i, name] of [OURS, "Butler RW 20261223120000", "Butler of mine", "Backup"].entries()) {
        put(`boot/config/plugins/dynamix.my.servers/keys/${i}.json`, JSON.stringify({ name }))
      }
      put("boot/config/custom/ouro-events/bootstrap-spool.sh")
      put("boot/config/custom/ouro-authority/start.sh")
      put("boot/config/custom/ouro-butler/docker-man-template-transaction.json")
      put("boot/config/custom/mine.sh")
      put("mnt/user/appdata/ouro-authority/incoming-token")
      put("mnt/user/appdata/ouro-butler/agent/TACIT.md")
      put("mnt/user/appdata/jellyfin/data")
      put("run/cgroup2-unraid.pid", "")
      fs.mkdirSync(path.join(host, "sys/fs/cgroup/ouro-authority/ouro-keep"), { recursive: true })
      const moved = `APPDATA=/mnt/user/appdata/ouro-butler\nAUTHORITY=/mnt/user/appdata/ouro-authority\nEVENTS=/boot/config/custom/ouro-events\n${block}`
        .replace(/(^|[\s="])\/(boot|run|var\/lib|sys|mnt)\//gmu, `$1${host}/$2/`)
      const script = `set -euo pipefail
UNINSTALL=1 CONTAINER=ouro-butler VAULT_CONTAINER=ouro-butler-vault TTY=/dev/null
CALLS=${host}/calls; ANSWERS=${JSON.stringify(answers)}
say() { echo "say $*"; }; ok() { echo "ok $*"; }; die() { echo "die $*"; exit 1; }
confirm() { echo "ask $*"; local a=\${ANSWERS:0:1}; ANSWERS=\${ANSWERS:1}; test "$a" = y; }
docker() { echo "docker $*" >> "$CALLS"; case "$1" in images) printf '%s\\n' ghcr.io/ourostack/butler:0.2.0-alpha.3 jellyfin/jellyfin:latest ;; container) case "$3" in ouro-butler|ouro-butler-vault) ;; *) false ;; esac ;; esac; }
pgrep() { case "$*" in *butler-upgrade*) ${options.upgrading ? "true" : "false"} ;; *) false ;; esac; }
pkill() { echo "pkill $*" >> "$CALLS"; return 1; }
crontab() { if test "$1" = -l; then cat ${host}/crontab; else cat > ${host}/crontab.new; mv ${host}/crontab.new ${host}/crontab; fi; }
mountpoint() { true; }; umount() { echo "umount $*" >> "$CALLS"; }
unraid-api() { echo "unraid-api $*" >> "$CALLS"; ${options.keyFails ? "false" : "true"}; }
${moved}
echo "went on to install"`
      const result = spawnSync("bash", ["-c", script], { encoding: "utf8" })
      const read = (file: string) => fs.readFileSync(path.join(host, file), "utf8")
      const has = (file: string) => fs.existsSync(path.join(host, file))
      return { ...result, read, has, calls: has("calls") ? read("calls") : "", done: () => fs.rmSync(host, { recursive: true, force: true }) }
    }

    it("takes away everything the installer made, nothing of the owner's, and keeps his files unless told", () => {
      const run = uninstall("yn")
      try {
        expect(run.status, run.stdout + run.stderr).toBe(0)
        expect(run.stdout).not.toContain("went on to install")
        expect(run.read("boot/config/go")).toBe("#!/bin/bash\n/usr/local/sbin/emhttp\necho the owner's own line\n")
        expect(run.read("crontab")).toBe("0 4 * * * the owner's own job\n")
        expect(run.read("var/lib/docker/unraid-autostart")).toBe("jellyfin 5\nouro-butler-friend 3\n")
        for (const gone of ["boot/config/stop", "boot/config/go.butler", "boot/config/custom/ouro-authority", "boot/config/custom/ouro-butler", "boot/config/custom/ouro-events",
          "boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml", "mnt/user/appdata/ouro-authority", "sys/fs/cgroup/ouro-authority", "run/ouro-authority-shutdown"]) expect(run.has(gone), gone).toBe(false)
        for (const kept of ["boot/config/custom/mine.sh", "boot/config/plugins/dockerMan/templates-user/my-jellyfin.xml", "mnt/user/appdata/jellyfin/data", "mnt/user/appdata/ouro-butler/agent/TACIT.md"]) expect(run.has(kept), kept).toBe(true)
        expect(run.calls.match(/^unraid-api .*$/gmu)).toEqual([OURS, "Butler RW 20261223120000"].map((name) => `unraid-api apikey --delete --name ${name} --json`))
        expect(run.calls.match(/^docker rm.*$/gmu)).toEqual(["docker rm -f ouro-butler-vault", "docker rm -f ouro-butler", "docker rmi ghcr.io/ourostack/butler:0.2.0-alpha.3"])
        expect(run.stdout).toContain("The Butler is off this server.")
        expect(run.stdout).toContain("His files are still in")
      } finally { run.done() }
    })

    it("deletes his files only on a second yes, and touches nothing on a no", () => {
      const all = uninstall("yy")
      try {
        expect(all.status, all.stdout + all.stderr).toBe(0)
        expect(all.has("mnt/user/appdata/ouro-butler")).toBe(false)
        expect(all.has("mnt/user/appdata/jellyfin/data")).toBe(true)
      } finally { all.done() }
      for (const run of [uninstall("n"), uninstall("yy", { upgrading: true })]) {
        try {
          expect(run.status).toBe(1)
          expect(run.calls).toBe("")
          expect(run.has("mnt/user/appdata/ouro-authority/incoming-token")).toBe(true)
          expect(run.read("crontab")).toContain("gateway-keeper-watchdog")
        } finally { run.done() }
      }
    })

    it("leaves someone else's stop file, and says what it could not remove", () => {
      const run = uninstall("yn", { stop: "#!/bin/bash\necho mine\n", keyFails: true })
      try {
        expect(run.status).toBe(1)
        expect(run.read("boot/config/stop")).toContain("echo mine")
        expect(run.stdout).toContain("this is still here:")
        expect(run.stdout).toContain(`the Unraid API key "${OURS}": delete it in Settings`)
      } finally { run.done() }
    })
  })

  it("keeps the addresses and containers the owner listed when it installs over his kept files", () => {
    const code = /HOUSEHOLD_NAME=\$HOUSEHOLD_NAME node -e '([\s\S]*?)' "\$BUNDLE\/house\/house\.json"/u.exec(source)?.[1] ?? ""
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-house-"))
    const file = path.join(dir, "house.json")
    const write = () => JSON.parse(spawnSync(process.execPath, ["-e", code, file], { encoding: "utf8", env: { OWNER_NAME: "Sam", BUTLER_NAME: "Butler", HOUSEHOLD_NAME: "home" } }).stdout)
    try {
      expect(write()).toEqual({ ownerName: "Sam", butlerName: "Butler", householdName: "home", publicEndpoints: [], requiredContainers: [] })
      fs.writeFileSync(file, JSON.stringify({ ownerName: "Old", publicEndpoints: [{ name: "Site", url: "https://example.com" }], requiredContainers: ["web"] }))
      expect(write()).toEqual({ ownerName: "Sam", butlerName: "Butler", householdName: "home", publicEndpoints: [{ name: "Site", url: "https://example.com" }], requiredContainers: ["web"] })
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  it("asks his releases for the newest version, and names the address people download it from", () => {
    expect(source).toContain('fetch("https://github.com/ourostack/butler/releases/latest")')
    expect(source).toContain("IMAGE_REPO=ghcr.io/ourostack/butler\n")
    expect(source).toContain("https://ouroboros.bot/butler/install.sh")
  })
})

import { execFile, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"
import { createProductionTelegramRelationshipComposition } from "@harness/senses/telegram"
import { describe, expect, it } from "vitest"
import { TEST_HOUSE } from "../fixtures/sanctuary-house"
import { useRelationshipRoles } from "../test-helpers/relationship-roles"

useRelationshipRoles()

const ROOT = path.resolve(__dirname, "../../..")
const INSTALLER = path.join(ROOT, "deploy/unraid/install.sh")
const source = fs.readFileSync(INSTALLER, "utf8")
/** Part of the script, from one marker up to the next. */
const between = (from: string, to: string) => {
  const start = source.indexOf(from), end = source.indexOf(to, start)
  if (start < 0 || end < 0) throw new Error(`the installer no longer holds ${start < 0 ? from : to}`)
  return source.slice(start, end)
}
/** His file helpers as they ship, without needing his user on this machine. */
const AS_HIM = "as_butler() { \"$@\"; }"
const FILES = `setpriv() { shift 5; "$@"; }\n${between("as_butler() {", "# Starts his vault.")}`

describe("Unraid first-install script", () => {
  it("is valid bash and executable", () => {
    const check = spawnSync("bash", ["-n", INSTALLER], { encoding: "utf8" })
    expect(check.status, check.stderr).toBe(0)
    expect(fs.statSync(INSTALLER).mode & 0o111).not.toBe(0)
  })

  it("prints its header for --help and rejects unknown options before touching the host", () => {
    const help = spawnSync("bash", [INSTALLER, "--help"], { encoding: "utf8" })
    expect(help.status).toBe(0)
    expect(help.stdout).toContain("Media Server Butler installer for Unraid 7.2 or newer.")
    expect(help.stdout).toContain("--vault-server <url>")
    expect(help.stdout).not.toContain("set -euo pipefail")
    const unknown = spawnSync("bash", [INSTALLER, "--frobnicate"], { encoding: "utf8" })
    expect(unknown.status).toBe(1)
    expect(unknown.stderr).toContain("unknown option --frobnicate")
  })

  it("switches automatic updates with the program that came with the release he runs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "butler-auto-"))
    try {
      const block = between('if test -n "$AUTO_UPDATE"; then', "# An install or update that didn't finish")
      const run = () => spawnSync("bash", ["-c", `set -euo pipefail\nAUTO_UPDATE=on AUTHORITY=${root}\nsay() { echo "== $*"; }\ndie() { echo "STOPPED: $*"; exit 1; }\nnode() { echo "node $*"; }\n${block}\necho went on`], { encoding: "utf8" }).stdout
      expect(run()).toContain("STOPPED: no installed Butler")
      fs.writeFileSync(path.join(root, "active.json"), "{}")
      expect(run()).toContain("STOPPED: the release he runs can't update itself; run this with --update first, then again with --auto-update on")
      fs.mkdirSync(path.join(root, "package/deploy/unraid"), { recursive: true })
      fs.writeFileSync(path.join(root, "package/deploy/unraid/auto-update.mjs"), "")
      expect(run()).toBe(`== 2. switching automatic updates on\nnode ${root}/package/deploy/unraid/auto-update.mjs on\n`)
      for (const [options, said] of [[["--auto-update"], "say --auto-update on or --auto-update off"], [["--auto-update", "maybe"], "say --auto-update on or --auto-update off"], [["--auto-update", "on", "--update"], "choose one of"]] as const) {
        const refused = spawnSync("bash", [INSTALLER, ...options], { encoding: "utf8" })
        expect(refused.status).toBe(1)
        expect(refused.stderr).toContain(said)
      }
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  })

  it("needs a terminal for its questions, and none for an update, which cron can run", () => {
    const block = between("# An update asks nothing", "test -r /etc/unraid-version")
    const run = (update: string) => spawnSync("bash", ["-c", `set -euo pipefail\nTTY=/nowhere/tty UPDATE=${update}\ndie() { echo "STOPPED: $*"; exit 1; }\n${block}\nprintf hello > "$TTY"; echo "on $TTY"`], { encoding: "utf8" }).stdout
    expect(run("1")).toBe("on /dev/null\n")
    expect(run("")).toContain("STOPPED: this installer needs a terminal")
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
      if (request.url === "/json") {
        let sent = ""
        request.on("data", (part) => { sent += part }).on("end", () => {
          const { method, params } = JSON.parse(sent) as { method: string; params: string[] }
          const failed = params[0] === "fault"
          response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: failed ? null : method === "auth.login" && params[0] === "right pass", error: failed ? { message: "Unknown method" } : null, id: 1 }))
        })
        return
      }
      if (request.url?.startsWith("/api?")) {
        const key = new URL(request.url, "http://sab").searchParams.get("apikey"), good = key === "right&key"
        if (key === "wrong-name") { response.writeHead(403).end("Access denied - Hostname verification failed: https://sabnzbd.org/hostname-check"); return }
        response.writeHead(200, { "content-type": "application/json" }).end(good ? '{"queue":{}}' : '{"status":false,"error":"API Key Incorrect"}')
        return
      }
      const good = request.headers["x-api-key"] === "right-key" && ["/api/v3/system/status", "/api/v1/system/status"].includes(request.url!)
      if (request.headers["x-api-key"] === "web-page") response.writeHead(200, { "content-type": "text/html" }).end("<html>hello</html>")
      else if (request.headers["x-api-key"] === "other-app") response.writeHead(200, { "content-type": "application/json" }).end('{"name":"other"}')
      else response.writeHead(good ? 200 : 401, { "content-type": "application/json" }).end('{"version":"4"}')
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // The media part of the script on its own, with its questions answered from a list instead of a terminal.
    const start = source.indexOf('if test -n "$MEDIA"; then')
    const part = source.slice(start, source.indexOf('if test -n "$UNINSTALL"; then', start))
    const helpers = `set -euo pipefail\nMEDIA=1 CONTAINER=ouro-butler BUNDLE="${bundle}" TTY=/dev/stdout\nsay() { echo "== $*"; }\nok() { echo "ok $*"; }\ndie() { echo "STOPPED: $*"; exit 1; }
${FILES}
docker() { case "$1" in inspect) echo /home/ouro/.ouro-cli; echo /home/ouro/AgentBundles/butler.ouro ;; restart) echo "restarted $2" >&2 ;; esac; }
N=0; answer() { N=$((N + 1)); printf -v "$1" '%s' "\${ANSWERS[$N]-}"; }
ask() { echo "$2"; answer "$1"; }
ask_secret() { answer "$1"; }\n`
    const run = (answers: string[]) => new Promise<string>((resolve) => {
      execFile("bash", ["-c", `${helpers}ANSWERS=(unused ${answers.map((a) => `'${a}'`).join(" ")})\n( ${part}\n) 2>&1 | cat`], (_error, stdout, stderr) => resolve(stdout + stderr))
    })
    try {
      const nothing = await run(["", "", "", "", "", "", ""])
      expect(nothing).toContain("Nothing changed.")
      expect(nothing).not.toContain("restarted")
      const output = await run(["sonarr.local", url, "wrong-key", url, "web-page", url, "other-app", "http://127.0.0.1:99999", "k", url.replace("//", "//me:hidden@"), "right-key", `${url}/`, "right-key", "http://127.0.0.1:1", "k", "", "", "", "", url, "wrong-name", url, "wrong-key", url, "right&key", url, "fault", url, "wrong pass", url, "right pass", url, "wrong-key", url, "right-key"])
      expect(output).toContain("needs to start with http://")
      expect(output).toContain("Sonarr: it refused that key")
      expect(output.match(/Sonarr: something answered there \(HTTP 200\), but not as sonarr does/gu)).toHaveLength(2)
      expect(output).toContain("Sonarr: that is not a valid address")
      expect(output).toContain("Sonarr: leave the user name and password out of the address")
      expect(output).not.toContain("hidden")
      expect(output).toContain("ok Sonarr is connected")
      expect(output.indexOf("he deletes a film or episode that is plainly fake")).toBeLessThan(output.indexOf("Sonarr address"))
      expect(output).toMatch(/Radarr: nothing answered there/u)
      expect(output).toContain("now http://kept")
      expect(output).toContain("SABnzbd: it refused that key")
      expect(output).toContain("SABnzbd: it does not accept that name for the server")
      expect(output).toContain("ok SABnzbd is connected")
      expect(output).toMatch(/Deluge: something answered there \(HTTP 200\), but not as deluge does/u)
      expect(output).toContain("Deluge: it refused that password")
      expect(output).toContain("ok Deluge is connected")
      expect(output).toContain("Bookshelf: it refused that key")
      expect(output).toContain("ok Bookshelf is connected")
      expect(output).not.toMatch(/right.(?:key|pass)/u)
      expect(output).toContain("restarted ouro-butler")
      expect(JSON.parse(fs.readFileSync(path.join(bundle, "mcp/media-credentials.json"), "utf8"))).toEqual({ jellyfin: { url: "http://kept", apiKey: "kept" }, sonarr: { url, apiKey: "right-key" }, sabnzbd: { url, apiKey: "right&key" }, deluge: { url, password: "right pass" }, bookshelf: { url, apiKey: "right-key" } })
      expect(JSON.parse(fs.readFileSync(path.join(bundle, "agent.json"), "utf8"))).toEqual({ version: 2, mcpServers: { other: { command: "x" }, media: { command: "node", args: ["/home/ouro/AgentBundles/butler.ouro/mcp/media-mcp.mjs"] } } })
      // A file the owner broke by hand is named, kept as it is, and never quoted: it may hold a key.
      fs.writeFileSync(path.join(bundle, "agent.json"), '{\n  "secret": "hush",\n}')
      const broken = await run([url, "right-key"])
      expect(broken).toMatch(/STOPPED: \S+agent\.json is not valid JSON/u)
      expect(broken).not.toContain("hush")
      expect(fs.readFileSync(path.join(bundle, "agent.json"), "utf8")).toContain("hush")
    } finally {
      server.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 120_000)

  it("never replaces one of his files with nothing, and never writes through a link he left", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-write-"))
    const file = path.join(dir, "house.json"), host = path.join(dir, "host-file")
    const write = (from: string) => spawnSync("bash", ["-c", `set -euo pipefail\n${FILES}\n${from} | write_butler_file "${file}"`], { encoding: "utf8" })
    try {
      fs.writeFileSync(file, "kept")
      fs.writeFileSync(host, "host")
      fs.symlinkSync(host, `${file}.tmp`)
      expect(write("false").status).toBe(1)
      expect(fs.readFileSync(file, "utf8")).toBe("kept")
      expect(write("printf new").status).toBe(0)
      expect(fs.readFileSync(file, "utf8")).toBe("new")
      expect(fs.readFileSync(host, "utf8")).toBe("host")
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
      expect(source).toContain('as_butler() { setpriv --reuid 10001 --regid 10001 --clear-groups "$@"; }')
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })

  describe("his vault", () => {
    const block = between("# Whether his unlock phrase is on this server.", "printf '%s' \"$ANTHROPIC_KEY\" | ouro_stdin auth")
    const HERE = "http://127.0.0.1:8743"
    /** Runs step 4 on a pretend server. `phrase` is what \`vault status\` says first; creating the vault makes it available. */
    function vault(options: { phrase: string; at?: string; data?: string; server?: string; createFails?: boolean }) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-vault-"))
      const data = path.join(dir, "vault")
      if (options.data) { fs.mkdirSync(data); fs.writeFileSync(path.join(data, options.data), "secrets") }
      fs.writeFileSync(path.join(dir, "agent.json"), JSON.stringify(options.at ? { vault: { serverUrl: options.at } } : {}))
      fs.writeFileSync(path.join(dir, "status"), options.phrase)
      const result = spawnSync("bash", ["-c", `set -euo pipefail
AGENT=butler BUNDLE="${dir}" VAULT_DATA="${data}" VAULT_URL=${HERE} VAULT_SERVER="${options.server ?? ""}" VAULT_EMAIL=a@b.c VAULT_IMAGE=v VAULT_CONTAINER=c VAULT_PORT=8743 TTY=/dev/null
say() { :; }; ok() { echo "ok $*"; }; die() { echo "STOPPED: $*"; exit 1; }
${AS_HIM}
docker() { :; }; start_vault() { echo "start $1"; mkdir -p "$VAULT_DATA"; }
ouro() { cat "${dir}/status"; }
create() { echo "create" >&2; ${options.createFails ? "false" : `echo 'local unlock: available' > "${dir}/status"`}; }
ouro_stdin() { cat > /dev/null; create; }; ouro_interactive() { create; }
${block}`], { encoding: "utf8" })
      const folders = fs.readdirSync(dir).filter((name) => name.startsWith("vault"))
      const kept = folders.some((name) => options.data && fs.existsSync(path.join(dir, name, options.data)))
      fs.rmSync(dir, { recursive: true, force: true })
      return { output: result.stdout + result.stderr, status: result.status, folders, kept }
    }

    it("is made once, and opened again after that", () => {
      const first = vault({ phrase: "local unlock: not checked" })
      expect(first.output).toMatch(/start true[\s\S]*start false[\s\S]*ok vault ready/u)
      const again = vault({ phrase: "local unlock: available", at: HERE, data: "db.sqlite3" })
      expect(again.status, again.output).toBe(0)
      expect(again.output).not.toMatch(/create|start true/u)
      expect(again.folders).toEqual(["vault"])
    })

    it("is never deleted or replaced when its state is unknown", () => {
      const unknown = vault({ phrase: "docker: no space left on device", at: HERE, data: "db.sqlite3" })
      expect(unknown.status).toBe(1)
      expect(unknown.output).toContain("no space left on device")
      expect(unknown.output).toContain("could not tell whether he already has a vault")
      expect(unknown.output).not.toMatch(/start|create/u)
      expect(unknown.folders).toEqual(["vault"])
      // Its phrase really is gone: it is moved aside, not deleted.
      const unopened = vault({ phrase: "local unlock: missing", at: HERE, data: "db.sqlite3" })
      expect(unopened.status, unopened.output).toBe(0)
      expect(unopened.folders).toEqual(["vault", expect.stringMatching(/^vault\.unopened-\d{14}$/u)])
      expect(unopened.kept).toBe(true)
    })

    it("stops when a restore brought his phrase without his vault, or the vault could not be made", () => {
      const lost = vault({ phrase: "local unlock: available", at: HERE })
      expect(lost.status).toBe(1)
      expect(lost.output).toContain("his unlock phrase is here, but his vault is not")
      const failed = vault({ phrase: "local unlock: not checked", createFails: true })
      expect(failed.status).toBe(1)
      expect(failed.output).toContain("creating the vault did not finish")
    })

    it("stays where it is: another server is refused, not ignored", () => {
      const elsewhere = "https://vault.example.com"
      expect(vault({ phrase: "local unlock: available", at: HERE, data: "db.sqlite3", server: elsewhere }).output).toContain("STOPPED: his vault is already on this server; run this again without --vault-server")
      expect(vault({ phrase: "local unlock: available", at: elsewhere }).output).toContain(`STOPPED: his vault is already at ${elsewhere}; run this again with --vault-server ${elsewhere}`)
      expect(vault({ phrase: "local unlock: available", at: elsewhere, server: `${elsewhere}/` }).status).toBe(0)
      expect(vault({ phrase: "local unlock: not checked", server: elsewhere }).output).toContain("ok vault ready")
    })

    it("keeps its data and goes back to the old one when an update of it fails", () => {
      const part = between("  # A newer installer may bring a newer vault.", '  install -d -m 0700 -o 0 -g 0 "$STAGE"\n  stage_from_image')
      const update = (options: { image?: string; running?: boolean; fails?: string; copyFails?: boolean; unfinished?: string; answers?: boolean; gone?: boolean; stuck?: boolean }) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "butler-vault-update-"))
        fs.mkdirSync(path.join(dir, "vault"))
        fs.writeFileSync(path.join(dir, "vault/db"), "good")
        fs.mkdirSync(path.join(dir, "vault.before-update"))
        fs.writeFileSync(path.join(dir, "vault.before-update/db"), "older")
        if (options.unfinished) { fs.mkdirSync(path.join(dir, "vault.updating")); fs.writeFileSync(path.join(dir, "vault.updating/db"), options.unfinished) }
        if (options.gone) fs.rmSync(path.join(dir, "vault"), { recursive: true })
        const result = spawnSync("bash", ["-c", `set -euo pipefail
VAULT_DATA="${dir}/vault" VAULT_CONTAINER=c VAULT_IMAGE=new
ok() { echo "ok $*"; }; die() { echo "STOPPED: $*"; exit 1; }
docker() { case "$1 \${3-}" in "inspect {{.Config.Image}} {{.State.Running}}") echo "${options.image ?? "old"} ${options.running ?? true}" ;; inspect*) echo ${options.image ?? "old"} ;; start*) echo > "${dir}/started-again" ;; esac; }
vault_answers() { ${options.answers ?? true}; }
${options.stuck ? "mv() { return 1; }" : ""}
start_vault() { echo "start $VAULT_IMAGE"; if test "$VAULT_IMAGE" = "${options.fails ?? ""}"; then echo changed > "$VAULT_DATA/db"; return 1; fi; }
${options.copyFails ? 'cp() { mkdir -p "$3"; return 1; }' : ""}
${part}`], { encoding: "utf8" })
        const read = (name: string) => fs.readFileSync(path.join(dir, name), "utf8")
        const answer = { output: result.stdout + result.stderr, status: result.status, now: read("vault/db"), before: read("vault.before-update/db"), folders: fs.readdirSync(dir) }
        fs.rmSync(dir, { recursive: true, force: true })
        return answer
      }
      expect(update({})).toMatchObject({ status: 0, now: "good", before: "good", folders: ["vault", "vault.before-update"] })
      expect(update({ image: "new" }).output).toBe("")
      expect(update({ image: "new", running: false }).output).toContain("start new")
      expect(update({ image: "new", answers: false }).output).toContain("start new")
      const failed = update({ fails: "new" })
      expect(failed).toMatchObject({ status: 1, now: "good", before: "older", folders: ["vault", "vault.before-update", expect.stringMatching(/^vault\.failed-/u)] })
      // One cut off partway: the copy from before is what counts, unless the new vault got as far as working.
      expect(update({ image: "new", running: false, unfinished: "from before", answers: false })).toMatchObject({ status: 0, now: "from before", before: "from before" })
      // Running is not working: one that never answers is put back and started again, and the owner hears it.
      const silent = update({ image: "new", unfinished: "from before", answers: false })
      expect(silent).toMatchObject({ status: 0, now: "from before", before: "from before" })
      expect(silent.output).toMatch(/his vault is as it was before[\s\S]*vault\.failed-[\s\S]*start new/u)
      // One that worked and was used since is never swapped for the old copy, even when a newer image is due.
      expect(update({ image: "old", unfinished: "from before" })).toMatchObject({ status: 0, now: "good", before: "good", folders: ["vault", "vault.before-update"] })
      // Cut off between the two renames.
      expect(update({ unfinished: "from before", gone: true, answers: false })).toMatchObject({ status: 0, now: "from before" })
      // A rename that fails stops everything, with both copies where they were.
      expect(update({ unfinished: "from before", answers: false, stuck: true })).toMatchObject({ status: 1, now: "good", before: "older", folders: ["vault", "vault.before-update", "vault.updating"] })
      expect(update({ image: "new", unfinished: "from before" })).toMatchObject({ status: 0, now: "good", before: "from before", folders: ["vault", "vault.before-update"] })
      expect(failed.output).toMatch(/start new[\s\S]*start old[\s\S]*STOPPED: the new vault did not start/u)
      const full = update({ copyFails: true })
      expect(full).toMatchObject({ status: 1, now: "good", before: "older", folders: ["started-again", "vault", "vault.before-update"] })
      expect(full.output).toContain("STOPPED: could not copy his vault")
    })
  })

  it("has root read his files only as him", () => {
    // Every program that opens one of his files runs through as_butler: root would follow a link he left there.
    const asRoot = [...source.matchAll(/^(.*?)(?<!as_butler )\bnode -e '[^']*'(.*)$/gmu)].map(([, before, after]) => `${before} ... ${after}`)
    expect(asRoot.length).toBeGreaterThan(3)
    for (const call of asRoot) expect(call).not.toMatch(/\$BUNDLE|\$CREDENTIALS|"\$1"/u)
    for (const name of ["where=$(", "FILE=$CREDENTIALS ", "REMOTE_VAULT=$(", "AT=$("]) expect(source).toContain(`${name}as_butler node -e`)
  })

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

  it("stores the owner's Telegram id in his vault and his files before he starts, because his Telegram waits for both", () => {
    const block = between("# His Telegram starts only once", '"${UPGRADE[@]}" preflight "$VERSION" --fresh')
    const run = (ouro: string, owner: string) => spawnSync("bash", ["-c", `set -euo pipefail\nAGENT=butler OWNER_ID=42 OWNER_NAME="Sam Lee" BOT_INFO=$'7\\tsome_bot' BUNDLE=/his\nok() { echo "ok $*"; }; die() { echo "STOPPED $*"; exit 1; }\nouro() { ${ouro}; }\nrecord_owner() { ${owner}; }\n${block}`], { encoding: "utf8" })
    const calls = run('echo "$@" >&2', `printf '[%s]' "$@" >&2`)
    // smoke-install.sh runs both against the real image, whose vault command refuses names it doesn't know.
    expect(calls.stderr).toBe("vault config set --agent butler --key telegram.ownerUserId --scope agent --value 42\n[Sam Lee][42][7]")
    expect(calls.stdout).toBe("ok owner Telegram id found, and he knows you as his owner\n")
    for (const [ouro, owner, says] of [
      ["return 1", "true", "storing your Telegram id in his vault failed"],
      ["true", "return 1", "writing down that you are his owner failed (above)"],
      ["true", "return 3", "his files in /his/friends name somebody else as his owner, or say that Telegram account is not. If you are his owner now, move that folder aside and run the installer again; he then starts without what he knows about people"],
    ]) {
      const refused = run(ouro!, owner!)
      expect([refused.status, refused.stdout]).toEqual([1, `STOPPED ${says}\n`])
    }
  })

  it("writes down who his owner is once, keeps what he knows of them, and never adds or promotes a second one", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "butler-owner-"))
    const friends = path.join(root, "friends")
    // The container's own work, done here by node with the same friend store: everything up to the image is docker's.
    const script = `set -euo pipefail\nAGENT=butler IMAGE=img BUNDLE="${root}"\ndocker() { while test "$1" != img; do shift; done; shift; local code=$2; shift 3; node -e "$code" "${friends}" "$@"; }\n${between("record_owner() {", "# His folders are his to change")}\nrecord_owner "$@"`
    const record = (...args: string[]) => spawnSync("bash", ["-c", script, "sh", ...args], { cwd: ROOT, encoding: "utf8" }).status
    const known = () => fs.readdirSync(friends).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(fs.readFileSync(path.join(friends, file), "utf8")) as Record<string, unknown> & { externalIds: { externalId: string; tenantId: string }[] })
    /** His Telegram's own check of the record, which throws when it isn't his owner's. */
    const opens = (person: string, bot: string) => createProductionTelegramRelationshipComposition("butler", { botToken: `${bot}:secret`, botId: bot, authorizedUserId: person, authorizedChatId: person }, root)
    const change = (fields: object) => {
      const [first] = known()
      fs.writeFileSync(path.join(friends, `${String(first!.id)}.json`), JSON.stringify({ ...first, ...fields }))
    }
    try {
      fs.copyFileSync(path.join(ROOT, "deploy/unraid/sanctuary.ouro/tool-profiles.json"), path.join(root, "tool-profiles.json"))
      await expect(opens("42", "7")).rejects.toThrow("Telegram owner Friend must be active")
      fs.rmSync(friends, { recursive: true }) // looking made it
      expect(record("Sam Lee", "42", "7")).toBe(0)
      await expect(opens("42", "7")).resolves.toBeDefined()
      expect(known()).toMatchObject([{ name: "Sam Lee", trustLevel: "family", admissionState: "active", initiativePolicy: "proactive", capabilityProfileId: "sanctuary-owner", externalIds: [{ provider: "telegram-user", externalId: "42", tenantId: "7" }] }])
      expect(fs.statSync(friends).mode & 0o077).toBe(0)
      change({ notes: { tea: { value: "green", savedAt: "2026-01-01T00:00:00.000Z" } } })
      const before = known()
      expect(record("Other", "42", "7")).toBe(0)
      expect(known()).toEqual(before)
      // Another bot, over kept files.
      expect(record("Sam Lee", "42", "8")).toBe(0)
      expect(known()).toMatchObject([{ name: "Sam Lee", notes: { tea: { value: "green" } } }])
      expect(known()[0]!.externalIds.map((id) => id.tenantId)).toEqual(["7", "8"])
      await expect(opens("42", "8")).resolves.toBeDefined()
      const refuses = (person: string, bot: string) => {
        const kept = known()
        expect(record("Kim", person, bot)).toBe(3)
        expect(known()).toEqual(kept)
      }
      // He has an owner, so a different person isn't added beside them: his events need exactly one.
      refuses("43", "8")
      // Two people on one record is nobody his Telegram would accept.
      const [owner] = known()
      change({ externalIds: [...owner!.externalIds, { ...owner!.externalIds[0], externalId: "43" }] })
      refuses("42", "7")
      change({ externalIds: owner!.externalIds, admissionState: "revoked" })
      refuses("42", "8")
      refuses("42", "9")
      change({ admissionState: "active", trustLevel: "friend", capabilityProfileId: "sanctuary-household" })
      refuses("42", "9")
      fs.rmSync(friends, { recursive: true })
      fs.writeFileSync(friends, "")
      expect(record("Sam Lee", "42", "7")).toBe(1)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }, 60_000)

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
UPDATE=1 VERSION=0.2.0-alpha.3 IMAGE=img STAGE=/stage VAULT_DATA=/no-vault-here CONTAINER=c AUTHORITY=/no-authority-here
say() { echo "say $*"; }; die() { echo "die $*"; exit 1; }
docker() { echo "docker $*" >&2; }; install() { echo "install $*"; }
stage_from_image() { echo "stage $*"; }; run_detached() { echo "detached $*"; return ${upgrade}; }
${between("UPGRADE_FILES=(", "UPGRADE=(node")}tool() { echo "tool $*"; return ${verify}; }; UPGRADE=(tool)
${block}
echo "went on to install"`], { encoding: "utf8" })
    const good = run(0, 0)
    expect(good.status, good.stderr).toBe(0)
    expect(good.stdout).toMatch(/stage sanctuary-butler-upgrade\.mjs sanctuary-replay-gate\.mjs docker-man-template-xml\.cjs\ndetached \S+ upgrade 0\.2\.0-alpha\.3 --no-gate\ntool verify\nsay done\n/u)
    expect(good.stdout).not.toContain("went on to install")
    expect(run(1, 0).stdout).toContain("die the update did not finish")
    expect(run(0, 1).stdout).toContain("verify found a problem")
    expect(source).toContain('die "no installed Butler to update; run this without --update to install one"')
  })

  it("refuses update after an undone install and still refuses a real installation", () => {
    const block = between('if test -n "$UPDATE"; then\n  docker container inspect', '\nif test -z "$VERSION"; then')
    const host = fs.mkdtempSync(path.join(os.tmpdir(), "butler-install-check-"))
    const run = (update: boolean, container: boolean, active: boolean) => {
      const authority = path.join(host, "authority")
      fs.mkdirSync(authority, { recursive: true })
      if (active) fs.writeFileSync(path.join(authority, "active.json"), "{}")
      else fs.rmSync(path.join(authority, "active.json"), { force: true })
      return spawnSync("bash", ["-c", `set -euo pipefail
UPDATE=${update ? "1" : '""'} CONTAINER=ouro-butler AUTHORITY=${JSON.stringify(authority)} BUNDLE=${JSON.stringify(host)}
docker() { ${container ? "true" : "false"}; }
die() { echo "$*"; exit 1; }; ok() { :; }; check_json() { :; }
${block}
echo accepted`], { encoding: "utf8" })
    }
    try {
      expect(run(true, false, true).stdout).toContain("no installed Butler to update")
      expect(run(false, false, true).stdout).toContain("a Butler is already installed")
      expect(run(false, true, true).stdout).toContain("container already exists")
      expect(run(false, false, false).stdout).toContain("accepted")
      expect(run(true, true, true).stdout).toContain("accepted")
    } finally { fs.rmSync(host, { recursive: true, force: true }) }
  })

  // Until #165 was fixed, a release's own tool could not take him back to it from the release after it.
  it.each([
    ["forward, with the new one's", "fixed", "old", "fixed from new"],
    ["back to a release that can't do it, with the running one's", "old", "fixed", "fixed from running"],
    ["back again after that was cut off, with the one's he left", "old", "fixed", "fixed from left", { from: { imageReference: "left" } }],
    ["between two that can't, with the new one's", "old", "old", "old from new"],
  ])("moves him %s tool", (_label, target, running, used, record?: object) => {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "butler-go-back-"))
    const tool = fs.readFileSync(path.join(ROOT, "deploy/unraid/sanctuary-butler-upgrade.mjs"), "utf8")
    if (record) fs.writeFileSync(path.join(stage, "upgrade.json"), JSON.stringify(record))
    fs.writeFileSync(path.join(stage, "fixed"), tool)
    fs.writeFileSync(path.join(stage, "old"), tool.replaceAll("beginningLifecycle", "LIFECYCLE"))
    const start = source.indexOf('  stage_from_image "${UPGRADE_FILES[@]}"\n')
    const result = spawnSync("bash", ["-c", `set -euo pipefail
IMAGE=new CONTAINER=c STAGE="${stage}" AUTHORITY="${stage}"
docker() { echo running; }
stage_from_image() { local kind=${target}; test "$IMAGE" = new || kind=${running}; cp "$STAGE/$kind" "$STAGE/sanctuary-butler-upgrade.mjs"; staged="$kind from $IMAGE"; }
${between("UPGRADE_FILES=(", "UPGRADE=(node")}${source.slice(start, source.indexOf("  # The live checks", start))}
echo "$staged, then $IMAGE"`], { encoding: "utf8" })
    fs.rmSync(stage, { recursive: true, force: true })
    expect(result.stdout, result.stderr).toBe(`${used}, then new\n`)
  })

  it.each([
    ["the running one's, while he runs on the v2 engine", '["node","/opt/ouro/dist/v2/start.js"]', "0"],
    ["the older one's own, while he doesn't", '["node","/opt/ouro/dist/heart/daemon/daemon-entry.js"]', "1"],
  ])("moves him to a release from before the v2 engine with %s", (_label, entrypoint, count) => {
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), "butler-leave-v2-"))
    const tool = fs.readFileSync(path.join(ROOT, "deploy/unraid/sanctuary-butler-upgrade.mjs"), "utf8")
    fs.writeFileSync(path.join(stage, "new"), tool.replaceAll("putBundleBackOnV1", "beforeTheV2Engine"))
    fs.writeFileSync(path.join(stage, "running"), tool)
    const start = source.indexOf('  stage_from_image "${UPGRADE_FILES[@]}"\n')
    const result = spawnSync("bash", ["-c", `set -euo pipefail
IMAGE=new CONTAINER=c STAGE="${stage}" AUTHORITY="${stage}"
docker() { case "$*" in *Entrypoint*) echo '${entrypoint}' ;; *) echo running ;; esac; }
stage_from_image() { cp "$STAGE/$IMAGE" "$STAGE/sanctuary-butler-upgrade.mjs"; }
${between("UPGRADE_FILES=(", "UPGRADE=(node")}${source.slice(start, source.indexOf("  # The live checks", start))}
grep -c beforeTheV2Engine "$STAGE/sanctuary-butler-upgrade.mjs" | sed 's/[1-9][0-9]*/1/'`], { encoding: "utf8" })
    fs.rmSync(stage, { recursive: true, force: true })
    expect(result.stdout.trim(), result.stderr).toBe(count)
  })

  it("copies every file its programs load from beside themselves, for an install and for an update", () => {
    const list = between("UPGRADE_FILES=(", "UPGRADE=(node")
    const calls = source.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("stage_from_image ") && !line.endsWith("{"))
    expect(calls).toHaveLength(2)
    for (const call of calls) {
      const staged = spawnSync("bash", ["-c", `stage_from_image() { printf '%s\\n' "$@"; }\n${list}${call}`], { encoding: "utf8" }).stdout.trim().split("\n")
      expect(staged).toContain("sanctuary-butler-upgrade.mjs")
      for (const file of staged.filter((name) => /\.(?:mjs|cjs|js)$/u.test(name))) {
        const code = fs.readFileSync(path.join(ROOT, "deploy/unraid", file), "utf8")
        const loads = [...code.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\(\s*)["']\.\/([^"']+)["']/gu)].map((match) => match[1])
        expect(staged, `${file} loads these from its own folder`).toEqual(expect.arrayContaining(loads))
        if (file === "sanctuary-butler-upgrade.mjs") expect(loads).toContain("sanctuary-replay-gate.mjs")
      }
    }
  })

  describe("--uninstall", () => {
    const start = source.indexOf('if test -n "$UNINSTALL"; then\n')
    const block = source.slice(start, source.indexOf("\nfi\n", start) + 4)
    const OURS = "Butler RO 20261223120000"

    // A pretend server: the block runs unchanged except that its absolute paths start in a temporary folder.
    function uninstall(answers: string, options: { stop?: string; stopBefore?: string; vaultAt?: string; keyFails?: boolean; upgrading?: boolean } = {}) {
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
        '(crontab -l; echo "*/10 * * * * auto-update.mjs run # ouro-butler-auto-update") | crontab - # ouro-butler-auto-update',
        "echo the owner's own line", "",
      ].join("\n"))
      put("boot/config/stop", options.stop ?? "#!/bin/bash\n# Ouro authority stop hook (run by Unraid)\n")
      if (options.stopBefore) put("boot/config/stop.before-butler", options.stopBefore)
      put("mnt/user/appdata/ouro-butler/agent/sanctuary.ouro/agent.json", JSON.stringify({ vault: { serverUrl: options.vaultAt ?? "http://127.0.0.1:8743" } }))
      put("var/lib/docker/unraid-autostart", "jellyfin 5\nouro-butler 0\nouro-butler-friend 3\n")
      put("crontab", "0 4 * * * the owner's own job\n*/2 * * * * /bin/sh gateway-keeper-watchdog.sh\n*/10 * * * * auto-update.mjs run # ouro-butler-auto-update\n")
      put("mnt/user/appdata/ouro-butler/trust/sanctuary/auto-update.json", '{"on":true}')
      put("boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml")
      put("boot/config/plugins/dockerMan/templates-user/.my-ouro-butler.xml.ouro-transaction.tmp") // a write that failed partway
      put("boot/config/plugins/dockerMan/templates-user/my-jellyfin.xml")
      for (const [i, name] of [OURS, "Butler RW 20261223120000", "Butler of mine", "Backup"].entries()) {
        put(`boot/config/plugins/dynamix.my.servers/keys/${i}.json`, JSON.stringify({ name }))
      }
      put("boot/config/custom/ouro-events/bootstrap-spool.sh")
      put("boot/config/custom/ouro-authority/start.sh")
      put("boot/config/custom/ouro-butler/docker-man-template-transaction.json")
      put("boot/config/custom/mine.sh")
      put("mnt/user/appdata/ouro-authority/incoming-token")
      put("mnt/user/appdata/ouro-authority/active.json", "{}")
      put("mnt/user/appdata/ouro-butler/agent/TACIT.md")
      put("mnt/user/appdata/jellyfin/data")
      put("run/cgroup2-unraid.pid", "")
      fs.mkdirSync(path.join(host, "sys/fs/cgroup/ouro-authority/ouro-keep"), { recursive: true })
      const moved = `APPDATA=/mnt/user/appdata/ouro-butler\nBUNDLE=/mnt/user/appdata/ouro-butler/agent/sanctuary.ouro\nAUTHORITY=/mnt/user/appdata/ouro-authority\nEVENTS=/boot/config/custom/ouro-events\n${block}`
        .replace(/(^|[\s="])\/(boot|run|var\/lib|sys|mnt)\//gmu, `$1${host}/$2/`)
      const script = `set -euo pipefail
UNINSTALL=1 CONTAINER=ouro-butler VAULT_CONTAINER=ouro-butler-vault VAULT_IMAGE=vaultwarden/server:1 TTY=/dev/null
CALLS=${host}/calls; ANSWERS=${JSON.stringify(answers)}
say() { echo "say $*"; }; ok() { echo "ok $*"; }; die() { echo "die $*"; exit 1; }
${AS_HIM}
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
        expect(run.has("mnt/user/appdata/ouro-butler/trust/sanctuary/auto-update.json")).toBe(false)
        expect(run.read("var/lib/docker/unraid-autostart")).toBe("jellyfin 5\nouro-butler-friend 3\n")
        for (const gone of ["boot/config/stop", "boot/config/go.butler", "boot/config/custom/ouro-authority", "boot/config/custom/ouro-butler", "boot/config/custom/ouro-events",
          "boot/config/plugins/dockerMan/templates-user/my-ouro-butler.xml", "boot/config/plugins/dockerMan/templates-user/.my-ouro-butler.xml.ouro-transaction.tmp", "mnt/user/appdata/ouro-authority", "sys/fs/cgroup/ouro-authority", "run/ouro-authority-shutdown"]) expect(run.has(gone), gone).toBe(false)
        for (const kept of ["boot/config/custom/mine.sh", "boot/config/plugins/dockerMan/templates-user/my-jellyfin.xml", "mnt/user/appdata/jellyfin/data", "mnt/user/appdata/ouro-butler/agent/TACIT.md"]) expect(run.has(kept), kept).toBe(true)
        expect(run.calls.match(/^unraid-api .*$/gmu)).toEqual([OURS, "Butler RW 20261223120000"].map((name) => `unraid-api apikey --delete --name ${name} --json`))
        expect(run.calls.match(/^docker rm.*$/gmu)).toEqual(["docker rm -f ouro-butler-vault", "docker rm -f ouro-butler", "docker rmi ghcr.io/ourostack/butler:0.2.0-alpha.3", "docker rmi vaultwarden/server:1"])
        expect(run.stdout).not.toContain("his vault account")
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

    it("puts back the shutdown script the install moved aside, and names a vault account kept elsewhere", () => {
      const run = uninstall("yy", { stopBefore: "#!/bin/bash\necho mine\n", vaultAt: "https://vault.example.com" })
      try {
        expect(run.status, run.stdout + run.stderr).toBe(0)
        expect(run.read("boot/config/stop")).toBe("#!/bin/bash\necho mine\n")
        expect(run.has("boot/config/stop.before-butler")).toBe(false)
        expect(run.stdout).toContain("his vault account: delete it at https://vault.example.com")
      } finally { run.done() }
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
    const code = /HOUSEHOLD_NAME=\$HOUSEHOLD_NAME as_butler node -e '([\s\S]*?)' "\$BUNDLE\/house\/house\.json"/u.exec(source)?.[1] ?? ""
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

#!/usr/local/bin/node
// Automatic updates, for an owner who switched them on: `install.sh --auto-update on|off` runs `auto-update.mjs on|off`.
//
// Cron then runs `auto-update.mjs run` every ten minutes. Most runs only see that it isn't time yet. Every six hours one
// looks for the newest release that GitHub's machines have installed and updated to (.github/workflows/try-release.yml
// marks it with tried.json), and moves to it with that release's own installer, as `install.sh --update` does by hand.
// Going back when a release doesn't start is the upgrade script's work; this only sees how it ended.
//
// It runs from the installed package, so an update brings the next version of it too. What it saw and did is in STATE,
// which the Butler can read but not change: he tells his owner about a failed update in his daily note
// (src/repertoire/house-sweep.ts). Only when he is not running does this speak, through Unraid's notifications.
//
// Two runs at once do no harm: the younger one sees the older and stops, and the upgrade script does the same.

import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CONTAINER, JOURNAL, ROOT, TRUST_HOST_DIR, UPGRADE_JOURNAL, imageReference } from "./sanctuary-butler-upgrade.mjs"

const PROGRAM = `${ROOT}/package/deploy/unraid/auto-update.mjs`
/** Inside his container this is /etc/ouro/trust/<his name>/auto-update.json. */
export const STATE = `${TRUST_HOST_DIR}/auto-update.json`
const RELEASES = "https://github.com/ourostack/butler/releases"
// Cron's own PATH leaves out /usr/local/bin, where Unraid keeps node and unraid-api. The same as the root service's.
const PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
const MINUTE = 60_000
/** An update costs him a few minutes away and up to a gigabyte, and there are often ten releases a day. */
const LOOK_EVERY = 6 * 60 * MINUTE
const QUIET = 10 * MINUTE
/** A stalled download never ends by itself. One that is only slow keeps the layers it has, so the next look goes on from there. */
const DOWNLOAD_AT_MOST = 2 * 60 * MINUTE
const LOG_KEPT = 200

const MARK = "ouro-butler-auto-update"
export const CRON = `*/10 * * * * [ ! -f ${PROGRAM} ] || /usr/local/bin/node ${PROGRAM} run >/dev/null 2>&1 # ${MARK}`
/** Unraid forgets root's crontab at a reboot and runs /boot/config/go, so this puts the line back. */
export const BOOT = `(crontab -l 2>/dev/null | grep -v ${MARK}; echo "${CRON}") | crontab - # ${MARK}`

// ---- releases -----------------------------------------------------------------

/** 0.2.0-alpha.9 is before 0.2.0-alpha.10, and that is before 0.2.0. Null for anything that isn't a release. */
const order = (version) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)(?:-alpha\.(\d+))?$/u.exec(version)
  return parts && [parts[1], parts[2], parts[3], parts[4] ?? Infinity].map(Number)
}
const compare = (a, b) => { const x = order(a), y = order(b), at = x.findIndex((part, i) => part !== y[i]); return at < 0 ? 0 : x[at] > y[at] ? 1 : -1 }
/** The releases newer than `version`, newest first. */
export const newerThan = (version, releases) => releases.filter((release) => order(release) && compare(release, version) > 0).sort((a, b) => compare(b, a))

// ---- what it keeps ------------------------------------------------------------

const EMPTY = { on: false, lookedAt: null, nextLookAt: null, waitingSince: null, behind: null, attempt: null, failed: [], log: [] }
/** A file that can't be read counts as off, so switching it on or off mends it; until then he tells his owner of newer versions. */
export function readState(file = STATE) {
  try { return { ...EMPTY, ...JSON.parse(readFileSync(file, "utf8")) } } catch { return EMPTY }
}
export function writeState(state, file = STATE) {
  const next = `${file}.${process.pid}.tmp`
  writeFileSync(next, `${JSON.stringify(state, null, 2)}\n`, { flush: true })
  chmodSync(next, 0o644)
  renameSync(next, file)
}
/** The log with one more line. The same line again only counts up, so waiting all day is one line. */
export function logged(log, said, at) {
  const last = log.at(-1)
  return last?.said === said ? [...log.slice(0, -1), { ...last, times: (last.times ?? 1) + 1, last: at }] : [...log, { at, said }].slice(-LOG_KEPT)
}

// ---- one look -----------------------------------------------------------------

/** What one run of cron does. Everything outside this program is reached through `host` (realHost below). */
export async function look(host) {
  const { on, nextLookAt } = host.read()
  if (!on || (nextLookAt && host.now() < Date.parse(nextLookAt)) || host.down()) return
  const iso = () => new Date(host.now()).toISOString()
  // A look that ends without setting the next one is waiting for something. How long that has gone on is what he tells his owner.
  const note = (said, changes = {}) => host.write({ ...host.read(), waitingSince: changes.nextLookAt ? null : host.read().waitingSince ?? iso(), ...changes, lookedAt: iso(), log: logged(host.read().log, said, iso()) })
  const later = () => ({ nextLookAt: new Date(host.now() + LOOK_EVERY).toISOString() })
  const didNotWork = ({ from, to }, why, told = false) => note(`The update from ${from} to ${to} didn't work: ${why} ${to} won't be tried here again.`,
    { attempt: null, ...later(), failed: [...host.read().failed, { version: to, from, at: iso(), why, ...(told ? { told } : {}) }] })

  // None of these ends the wait: the next run of cron looks again.
  const unfinished = host.unfinished()
  if (unfinished) return note(`Waiting: ${unfinished}.`)
  const live = host.live()
  if (!live) return note(`Waiting: there is no ${CONTAINER} container here that was made from a release.`)

  // A run that ended in the middle of an update, such as in a power cut. The root service has undone or finished it by now.
  const { attempt } = host.read()
  if (attempt && live.version === attempt.to) note(`He runs ${attempt.to}, though the run that moved him was cut off.`, { attempt: null, behind: null })
  else if (attempt) didNotWork(attempt, "it was cut off partway.")

  const failed = host.read().failed.filter(({ version }) => newerThan(live.version, [version]).length > 0)
  let newer, next
  try {
    newer = newerThan(live.version, await host.releases())
    for (const version of newer) if (!failed.some((one) => one.version === version) && await host.tried(version)) { next = version; break }
  } catch (error) { return note(`Waiting: couldn't read the releases (${error.message}).`) }
  if (newer.length === 0) return note(`He runs ${live.version}, and nothing newer is out.`, { behind: null, failed, ...later() })
  const was = host.read().behind
  host.write({ ...host.read(), failed, behind: was?.on === live.version ? was : { on: live.version, since: iso() } })
  if (!next) return note(`He runs ${live.version}. ${newer[0]} is out, but no newer release has both passed its try on GitHub and not failed here.`, later())

  const waits = (why) => note(`${next} is ready, but ${why}, so it waits.`)
  const busy = host.busy()
  if (busy) return waits(busy)
  let installer
  try { installer = await host.download(next) } catch (error) { return note(`Couldn't download ${next}: ${error.message}`, later()) }
  // That can take a while, so everything is looked at again.
  if (!host.read().on || host.down()) return
  const now = host.unfinished() ?? host.busy()
  if (now) return waits(now)

  const move = { from: live.version, to: next, at: iso() }
  note(`Moving from ${move.from} to ${move.to}.`, { attempt: move })
  const before = host.containers()
  const { ok, said } = host.install(next, installer)
  if (ok) return note(`He runs ${next}.`, { attempt: null, behind: null, ...later() })
  // While the update's record is there, going back isn't finished, however he looks: the root service puts the old release back later.
  if (host.containers() === before && !host.halfway()) {
    host.forget(next)
    return note(`Couldn't begin the update to ${next}, and nothing was changed: ${said}`, { attempt: null, ...later() })
  }
  const after = await host.settled()
  if (after?.version === next && !host.halfway()) {
    note(`He runs ${next}, but ${after.healthy ? "the check after the update found a problem" : "he isn't well on it"}: ${said}`, { attempt: null, behind: null, ...later() })
    return after.healthy ? host.tell(`The Butler was updated to ${next}, but the check afterwards found a problem`, said)
      : host.tell("The Butler isn't running well after an update", `He was updated from ${move.from} to ${next}. If he doesn't answer you, put the old one back: run his installer in the Unraid terminal with --update --version ${move.from}`)
  }
  const told = !after?.healthy && host.tell("The Butler is not running", `Updating him from ${move.from} to ${next} failed, and he did not come back. The server tries again by itself within the hour. If he still doesn't answer you then, run this in the Unraid terminal: node /mnt/user/appdata/ouro-butler/installer/sanctuary-butler-upgrade.mjs recover`)
  didNotWork(move, said, told)
  host.forget(next)
}

// ---- the server ---------------------------------------------------------------

const WORK = [
  [/\/sanctuary-butler-upgrade\.mjs$/u, () => "an install, update or rollback is running"],
  [/\/sanctuary-authority-root-lifecycle\.js$/u, () => "the root service is starting, or undoing an update"],
  [/\/docker-man-template-transaction\.mjs$/u, () => "an install is running"],
  [/\/ouro-butler-install\.sh$/u, () => "the installer is running"],
  [/\/auto-update\.mjs$/u, (does) => does === "run" ? "an earlier look is still at work" : null],
]
/** Other work on him that is running on this server, or null. Read from /proc, so a dead process holds nobody up; one in a container has its own pid namespace and doesn't count. */
export function otherWork(proc = "/proc", me = process.pid) {
  const namespace = (id) => readlinkSync(`${proc}/${id}/ns/pid`), host = namespace(me)
  // Field 22 of stat, counted from the bracket that closes the command's name, which may hold spaces.
  const started = (id) => { const stat = readFileSync(`${proc}/${id}/stat`, "utf8"); return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) }
  for (const id of readdirSync(proc).filter((name) => /^\d+$/u.test(name) && Number(name) !== me)) {
    try {
      const argv = readFileSync(`${proc}/${id}/cmdline`, "utf8").split("\0")
      for (const [program, what] of WORK) {
        const at = argv.findIndex((arg) => program.test(arg)), found = at < 0 ? null : what(argv[at + 1])
        if (!found || namespace(id) !== host) continue
        // Of two looks the older goes on.
        if (argv[at].endsWith("/auto-update.mjs") && (started(id) - started(me) || Number(id) - me) > 0) continue
        return found
      }
    } catch { /* it has ended */ }
  }
  return null
}

/** How many turns the v2 engine says are running; null when that engine isn't what runs him. */
export function turnsOnV2(run = spawnSync) {
  try {
    const { data } = JSON.parse(run("docker", ["exec", CONTAINER, "ouro-v2", "status", "--json"], { encoding: "utf8", timeout: MINUTE }).stdout)
    return data.daemon_running && Array.isArray(data.active_turns) ? data.active_turns.length : null
  } catch { return null }
}
/** How many people's chats are being answered on the v1 engine, by the check the root service makes before it stops him. */
function chatsOnV1() {
  try {
    const { CHATS_BEING_ANSWERED } = createRequire(import.meta.url)("../../dist/heart/daemon/sanctuary-authority-root-lifecycle.js")
    return Number(execFileSync("docker", ["exec", CONTAINER, "/usr/local/bin/node", "-e", CHATS_BEING_ANSWERED, "/home/ouro/AgentBundles"], { encoding: "utf8", timeout: MINUTE, stdio: ["ignore", "pipe", "ignore"] }))
  } catch { return null }
}
/**
 * Why this is a bad moment for him, or null. The root service writes its Telegram file when a message comes in, and when he
 * has dealt with one, so its time says when somebody last wrote. A Butler who isn't well can't say what he is doing, and
 * waiting for him to say it would keep the release that mends him away.
 */
export function badMoment({ now, telegram, healthy, turns }) {
  if (telegram !== null && now - telegram < QUIET) return "somebody wrote to him in the last ten minutes"
  const running = healthy ? turns() : 0
  return running === null ? "he can't say whether he is in the middle of something" : running > 0 ? "he is in the middle of something" : null
}

/** From what the installer printed: the lines that say why it stopped. */
export function reason(output) {
  const lines = output.replaceAll("\r", "").split("\n").map((line) => line.trim()).filter((line) => /^(?:STOPPED:|REFUSING:|FAIL |ROLLBACK FAILED:|!! upgrade FAILED:)/u.test(line))
  return (lines.length ? [...new Set(lines)].join(" ") : `the installer said nothing about why; its log is /var/log/ouro-butler-update.log.`).slice(0, 800)
}

/** `OURO_BUTLER_RELEASES` lets scripts/try-release.sh show it a release before that one is marked. */
export function realHost({ releases = process.env.OURO_BUTLER_RELEASES ?? RELEASES } = {}) {
  const docker = (args, options = {}) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim()
  const inspect = (name, format) => { try { return docker(["container", "inspect", "--format", format, name]) } catch { return null } }
  const get = (path) => fetch(`${releases}/${path}`, { signal: AbortSignal.timeout(MINUTE) })
  const good = (response) => { if (!response.ok) throw new Error(`HTTP ${response.status} for ${response.url}`); return response }
  const live = () => {
    const [image, status, health] = inspect(CONTAINER, "{{.Config.Image}} {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}")?.split(" ") ?? []
    const version = image?.split(":").at(-1)
    return version && order(version) ? { version, healthy: status === "running" && health === "healthy" } : null
  }
  return {
    now: Date.now,
    read: readState,
    write: writeState,
    /** The array, Docker or the whole server is on its way down, or not up yet. An update raises the same flag while it runs. */
    down() {
      if (existsSync("/run/ouro-authority-shutdown")) return true
      const unraid = "/var/local/emhttp/var.ini"
      if (existsSync(unraid) && !/^fsState="Started"/mu.test(readFileSync(unraid, "utf8"))) return true
      // A Docker that hangs gets 20 seconds, as in sanctuary-authority-service.sh.
      try { docker(["info"], { timeout: 20_000 }); return false } catch { return true }
    },
    unfinished() {
      const running = otherWork()
      if (running) return running
      if (existsSync(UPGRADE_JOURNAL)) return "an update stopped partway and isn't undone yet"
      if (existsSync(JOURNAL)) return "an install stopped partway and isn't undone yet"
      if (existsSync(`${dirname(JOURNAL)}/.${basename(JOURNAL)}.ouro-transaction.tmp`)) return "a template write stopped partway"
      if (existsSync("/boot/config/plugins/dockerMan/templates-user/.my-ouro-butler.xml.ouro-transaction.tmp")) return "a template write stopped partway"
      return existsSync(`${ROOT}/active.json`) ? null : "he isn't installed yet"
    },
    live,
    halfway: () => existsSync(UPGRADE_JOURNAL),
    containers: () => [CONTAINER, "ouro-butler-vault"].map((name) => inspect(name, "{{.Id}} {{.State.StartedAt}} {{.State.Status}}")).join("\n"),
    releases: async () => (await good(await get("latest/download/releases.json")).json()).map(({ version }) => version),
    async tried(version) {
      const response = await get(`download/v${version}/tried.json`)
      return response.status !== 404 && (await good(response).json()).version === version
    },
    busy() {
      const file = join(JSON.parse(readFileSync(`${ROOT}/active.json`, "utf8")).agentRoot, "authority", "telegram-state.json")
      // The image may carry both engines, but only one runs him. A broken v2 status must not fall back to v1's empty chats.
      const entrypoint = JSON.parse(inspect(CONTAINER, "{{json .Config.Entrypoint}}") ?? "[]")
      return badMoment({ now: Date.now(), healthy: live()?.healthy, telegram: existsSync(file) ? statSync(file).mtimeMs : null,
        turns: () => entrypoint.some((arg) => /\/v2\//u.test(arg)) ? turnsOnV2() : chatsOnV1() })
    },
    async download(version) {
      const installer = await good(await get(`download/v${version}/install.sh`)).text()
      docker(["pull", "--quiet", imageReference(version)], { timeout: DOWNLOAD_AT_MOST })
      return installer
    },
    install(version, installer) {
      const folder = mkdtempSync("/tmp/ouro-butler-auto-update-"), file = join(folder, "ouro-butler-install.sh")
      try {
        writeFileSync(file, installer, { mode: 0o700 })
        const { status, stdout, stderr } = spawnSync("/bin/bash", [file, "--update", "--version", version], { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"], env: { PATH, HOME: "/root" } })
        return { ok: status === 0, said: status === 0 ? "" : reason(`${stdout}\n${stderr}`) }
      } finally { rmSync(folder, { recursive: true, force: true }) }
    },
    /** After a rollback he takes a few minutes to be well. An older release took about eight (sanctuary-authority-root-lifecycle.ts). */
    async settled() {
      for (const until = Date.now() + QUIET; Date.now() < until && !live()?.healthy;) await new Promise((resolve) => setTimeout(resolve, 10_000))
      return live()
    },
    forget(version) { try { docker(["rmi", imageReference(version)]) } catch { /* something still uses it */ } },
    /** True when Unraid took it. */
    tell(subject, text) {
      try { execFileSync("/usr/local/emhttp/webGui/scripts/notify", ["-e", "Butler", "-s", subject, "-d", text, "-i", "alert"], { stdio: "ignore", timeout: MINUTE }); return true }
      catch (error) { writeState({ ...readState(), log: logged(readState().log, `Couldn't show this in Unraid's notifications: ${subject}. ${error.message}`, new Date().toISOString()) }); return false }
    },
  }
}

// ---- the switch ---------------------------------------------------------------

/** The text of a crontab or of /boot/config/go with this program's line in it once, or without it. */
export function withLine(text, line) {
  const kept = text.split("\n").filter((one) => !one.includes(MARK)).join("\n").replace(/\n*$/u, "\n")
  return line ? `${kept === "\n" ? "" : kept}${line}\n` : kept
}
export function wire(on, { go = "/boot/config/go", run = spawnSync } = {}) {
  const listed = run("crontab", ["-l"], { encoding: "utf8" })
  // Anything but "there is none" stops here, or writing it back would lose the owner's own lines.
  if (listed.status !== 0 && !/no crontab/iu.test(listed.stderr)) throw new Error(`couldn't read root's crontab: ${String(listed.stderr).trim()}`)
  writeFileSync(go, withLine(readFileSync(go, "utf8"), on ? BOOT : null))
  const saved = run("crontab", ["-"], { encoding: "utf8", input: withLine(listed.status === 0 ? listed.stdout : "", on ? CRON : null) })
  if (saved.status !== 0) throw new Error(`couldn't write root's crontab: ${String(saved.stderr).trim()}`)
}

async function main([command]) {
  if (!["on", "off", "run"].includes(command)) { console.error("Usage: auto-update.mjs <on|off|run>"); process.exit(2) }
  if (process.getuid() !== 0) { console.error("must run as root"); process.exit(2) }
  process.env.PATH = PATH
  if (command === "run") {
    try { await look(realHost()) } catch (error) {
      writeState({ ...readState(), log: logged(readState().log, `This look stopped: ${error.message}`, new Date().toISOString()) })
      throw error
    }
    return
  }
  const on = command === "on"
  wire(on)
  const at = new Date().toISOString(), state = readState()
  // How long he has been behind counts from now, not from before it was off.
  writeState({ ...state, on, nextLookAt: null, waitingSince: null, behind: null, log: logged(state.log, `Switched ${command}.`, at) })
  console.log(on
    ? `Automatic updates are on. Every six hours he looks for a newer release that has been tried, and moves to it when nobody is talking to him.\nWhat he looked at and did is in ${STATE}.`
    : "Automatic updates are off. He stays on the release he has until you update him.")
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) main(process.argv.slice(2)).catch((error) => { console.error(error.message); process.exit(1) })

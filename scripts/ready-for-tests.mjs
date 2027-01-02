#!/usr/bin/env node
// Makes this checkout ready for its tests: the harness's source in .harness at the version package.json pins, and both
// sets of packages as their lock files say. It fetches only what's missing or has moved, so it's safe to run every time.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

const root = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, "..")) // a branch from before this script can be given to another branch's copy
const harness = path.join(root, ".harness")
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"))
const pin = readJson(path.join(root, "package.json")).dependencies["@ouro.bot/cli"]
const tag = `v${pin}`
const START_AGAIN = "Move anything you want to keep out of .harness, delete .harness, and run this again."

// Named outright: when .harness/.git is missing or broken, git would otherwise look upward and act on this repository.
const git = (...args) => execFileSync("git", [`--git-dir=${path.join(harness, ".git")}`, ...args], { cwd: harness, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const works = (...args) => {
  try { return git(...args) } catch { return "" }
}
const commit = (name) => works("rev-parse", "--verify", "--quiet", `${name}^{commit}`)
const why = (error) => String(error.stderr || error.message).trim().split("\n").slice(0, 5).join("\n")

function harnessAtPin() {
  const there = lstatSync(harness, { throwIfNoEntry: false })
  const cloned = Boolean(there && existsSync(harness) && works("rev-parse", "--git-dir"))
  const wanted = cloned ? commit(`refs/tags/${tag}`) : ""
  if (wanted && wanted === commit("HEAD")) return
  if (there?.isSymbolicLink()) throw new Error(`.harness is a link to a checkout that isn't at ${tag}. Move that checkout to ${tag}, or remove the link and run this again.`)
  if (there && !cloned && readdirSync(harness).length) throw new Error(`.harness has files in it but isn't a working checkout. ${START_AGAIN}`)
  console.log(`Fetching the harness's source at ${tag}`)
  try {
    if (!cloned) execFileSync("git", ["init", "--quiet", harness], { stdio: ["ignore", "ignore", "pipe"] })
    if (!wanted) git("fetch", "--quiet", "--depth", "1", "https://github.com/ourostack/ouroboros", `refs/tags/${tag}:refs/tags/${tag}`)
    git("checkout", "--quiet", "--detach", `refs/tags/${tag}`)
  } catch (error) {
    throw new Error(`${why(error)}\nIf GitHub can be reached and has that version, .harness is in the way. ${START_AGAIN}`)
  }
}

/** Files of the harness that aren't as its tag has them. They're left alone, because someone may be trying something out. */
const changed = () => [
  ...git("status", "--porcelain", "--untracked-files=no").split("\n").filter(Boolean),
  ...git("ls-files", "--others", "--exclude-standard", "--", "src").split("\n").filter(Boolean).map((file) => `?? ${file}`),
]

function lockedAtPin() {
  const locked = readJson(path.join(root, "package-lock.json")).packages["node_modules/@ouro.bot/cli"]?.version
  if (locked !== pin) throw new Error(`package.json pins @ouro.bot/cli ${pin} and package-lock.json has ${locked ?? "none"}. Run \`npm install\`, then run this again.`)
}

/** `npm ci` clears node_modules first, so the note is there only after an install that finished. npm keeps its own list of
 *  what is in node_modules, so an install made since then shows too. */
function packages(directory) {
  const state = () => ["package-lock.json", "node_modules/.package-lock.json"].map((name) => {
    const file = path.join(directory, name)
    return existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : "none"
  }).join(" ")
  const note = path.join(directory, "node_modules", ".installed-from")
  if (existsSync(note) && readFileSync(note, "utf8") === state()) return
  console.log(`Installing packages in ${path.relative(root, directory) || "this repository"}`)
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: directory, stdio: "inherit" })
  writeFileSync(note, state())
}

try {
  lockedAtPin()
  harnessAtPin()
  const edits = changed()
  if (edits.length) console.warn(`The harness's source isn't as ${tag} has it, so results here can differ from everyone else's:\n${edits.slice(0, 10).join("\n")}${edits.length > 10 ? `\nand ${edits.length - 10} more` : ""}\n\`git -C .harness checkout HEAD -- .\` restores tracked files; move untracked source files out of .harness to remove them.`)
  packages(root)
  packages(harness)
  console.log(edits.length ? `Ready, with the harness at ${tag} and the changes above` : `Ready: the harness is at ${tag}`)
} catch (error) {
  console.error(`Not ready for the tests, which need the harness at ${tag}. ${why(error)}`)
  process.exitCode = 1
}

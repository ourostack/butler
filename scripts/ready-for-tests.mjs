#!/usr/bin/env node
// Makes this checkout ready for its tests: the harness's source in .harness at the version package.json pins, and both
// sets of packages as their lock files say. It fetches only what's missing or has moved, so it's safe to run every time.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs"
import * as path from "node:path"

const root = path.join(import.meta.dirname, "..")
const harness = path.join(root, ".harness")
const tag = `v${JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).dependencies["@ouro.bot/cli"]}`

const git = (...args) => execFileSync("git", ["-C", harness, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const commit = (name) => {
  try { return git("rev-parse", "--verify", "--quiet", `${name}^{commit}`) } catch { return "" }
}

function harnessAtPin() {
  // Without its own .git, git would answer for this repository instead.
  const cloned = existsSync(path.join(harness, ".git"))
  const wanted = cloned ? commit(`refs/tags/${tag}`) : ""
  if (wanted && wanted === commit("HEAD")) return
  if (lstatSync(harness, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`.harness is a link to a checkout that isn't at ${tag}. Move that checkout to ${tag}, or remove the link and run this again.`)
  console.log(`Fetching the harness's source at ${tag}`)
  if (!cloned) execFileSync("git", ["init", "--quiet", harness])
  if (!wanted) git("fetch", "--quiet", "--depth", "1", "https://github.com/ourostack/ouroboros", `refs/tags/${tag}:refs/tags/${tag}`)
  git("checkout", "--quiet", "--detach", `refs/tags/${tag}`)
}

/** `npm ci` clears node_modules first, so the note is there only after an install that finished. */
function packages(directory) {
  const lock = createHash("sha256").update(readFileSync(path.join(directory, "package-lock.json"))).digest("hex")
  const note = path.join(directory, "node_modules", ".installed-from")
  if (existsSync(note) && readFileSync(note, "utf8") === lock) return
  console.log(`Installing packages in ${path.relative(root, directory) || "this repository"}`)
  execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: directory, stdio: "inherit" })
  writeFileSync(note, lock)
}

try {
  harnessAtPin()
  packages(root)
  packages(harness)
  console.log(`Ready: the harness is at ${tag}`)
} catch (error) {
  console.error(`Not ready for the tests, which need the harness at ${tag}. ${String(error.stderr || error.message).trim()}`)
  process.exitCode = 1
}

#!/usr/bin/env node
// Prints `version=<next>` when this commit holds something that ships and isn't released yet, otherwise `version=`.
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { realpathSync } from "node:fs"

/** What the image or the installer carries. Tests, docs and workflows release nothing. */
export const ships = (file) => /^(?:src\/(?!__tests__\/)|deploy\/|assets\/|package(?:-lock)?\.json$|\.npmrc$|tsconfig\.json$|scripts\/forward-harness-paths\.mjs$)/u.test(file)

/** The harness published 0.1.x under his old image name, so his own versions start at 0.2.0-alpha.1. A commit
 * that doesn't contain the last release is older than it (a rerun of an old push), so it releases nothing. */
export function nextVersion(tags, changedSince, contains) {
  const numbers = tags.map((tag) => /^v0\.2\.0-alpha\.(\d+)$/u.exec(tag)?.[1]).filter(Boolean).map(Number)
  const last = Math.max(0, ...numbers)
  const tag = `v0.2.0-alpha.${last}`
  if (last > 0 && (!contains(tag) || !changedSince(tag).some(ships))) return ""
  return `0.2.0-alpha.${last + 1}`
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).split("\n").filter(Boolean)
  console.log(`version=${nextVersion(git("tag", "--list", "v*"), (tag) => git("diff", "--name-only", tag, "HEAD"), (tag) => git("tag", "--merged", "HEAD").includes(tag))}`)
}

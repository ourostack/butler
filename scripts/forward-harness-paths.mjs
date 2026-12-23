#!/usr/bin/env node
// Host scripts, the scheduler and older releases run the harness's programs at /opt/ouro/dist/…, where they were when the
// Butler shipped inside the harness. After a build this writes one line at each such path that loads the harness's own file,
// and fails when a path his files name exists in neither package.
//   node scripts/forward-harness-paths.mjs [folder]   (the folder that holds dist/ and node_modules/; default: this repo)
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOTS = ["deploy/unraid", "assets", "src", "scripts"]
const DIST_PATH = /(?:\/opt\/ouro\/|["'`\s/])dist\/([\w./-]+\.js)\b/gu

/** Every `dist/….js` path his files name, tests aside. */
export function namedPaths(root) {
  const found = new Set()
  for (const base of ROOTS) {
    const folder = path.join(root, base)
    if (!fs.existsSync(folder)) continue
    for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name)
      if (!entry.isFile() || file.includes(`${path.sep}__tests__${path.sep}`) || file === fileURLToPath(import.meta.url)) continue
      for (const [, name] of fs.readFileSync(file, "utf8").matchAll(DIST_PATH)) found.add(name)
    }
  }
  return [...found].sort()
}

export function writeForwards(root) {
  const harness = path.join(root, "node_modules/@ouro.bot/cli/dist")
  const forwarded = []
  const missing = []
  for (const name of namedPaths(root)) {
    const his = path.join(root, "dist", name)
    const target = path.join(harness, name)
    const text = `module.exports = require(${JSON.stringify(path.relative(path.dirname(his), target).split(path.sep).join("/"))})\n`
    if (fs.existsSync(his) && fs.readFileSync(his, "utf8") !== text) continue
    if (!fs.existsSync(target)) { missing.push(name); continue }
    fs.mkdirSync(path.dirname(his), { recursive: true })
    fs.writeFileSync(his, text)
    forwarded.push(name)
  }
  if (missing.length > 0) throw new Error(`his files name ${missing.map((name) => `dist/${name}`).join(", ")}, which neither his build nor the harness has. Fix the path, or pin a harness that has it.`)
  return forwarded
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const forwarded = writeForwards(path.resolve(process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "..")))
  console.log(`forwarded ${forwarded.length} harness paths: ${forwarded.join(", ")}`)
}

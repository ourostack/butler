#!/usr/bin/env node
const fs = require("fs"), path = require("path"), at = (f) => path.join(__dirname, f)
const args = process.argv.slice(2), house = JSON.parse(fs.readFileSync(at("house.json"), "utf8"))
fs.appendFileSync(at("calls"), JSON.stringify(args) + "\n")
const out = (x) => { fs.writeSync(1, JSON.stringify(x)); process.exit(x.ok ? 0 : 1) }
const value = (name) => args.find((x) => x.startsWith("--" + name + "="))?.split("=").slice(1).join("=")
const command = args[0] === "library" ? "library " + args[1] : args[0]
if (house.fails?.[command]) out(house.fails[command])
if (command === "library find") out({ ok: true, results: house.books.filter((b) => b.title.toLowerCase().includes(args.at(-1).toLowerCase())) })
if (command === "search") out({ ok: true, count: 1, results: [{ md5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", title: "The Salt Road", author: "Ada Quillfeather", ext: "epub" }] })
if (command === "get") { fs.writeFileSync(at("got.json"), JSON.stringify({ title: value("title"), authors: value("author") })); out({ ok: true, file: at("got.epub"), source: { md5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } }) }
if (command === "library add") {
  const book = { id: 41, ...JSON.parse(fs.readFileSync(at("got.json"), "utf8")) }
  if (!house.loses) fs.writeFileSync(at("house.json"), JSON.stringify({ ...house, books: [...house.books, book] }))
  out({ ok: true, results: [{ ok: true, already_in_library: false, book }] })
}
out({ ok: false, error: "unknown" })
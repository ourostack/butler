// Books through the typed media tools (#133), run as the harness runs them: the server over stdio, beside a stand-in for
// the house's books command that prints what the real one prints and writes down what it was called with.
import { execFileSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"

const SOURCE = resolve("deploy/unraid/sanctuary.ouro/mcp/media-mcp.mjs")
const MD5 = "a".repeat(32)
const STAND_IN = `#!${process.execPath}
const fs = require("fs"), path = require("path"), at = (f) => path.join(__dirname, f)
const args = process.argv.slice(2), house = JSON.parse(fs.readFileSync(at("house.json"), "utf8"))
fs.appendFileSync(at("calls"), JSON.stringify(args) + "\\n")
const out = (x) => { fs.writeSync(1, JSON.stringify(x)); process.exit(x.ok ? 0 : 1) }
const value = (name) => args.find((x) => x.startsWith("--" + name + "="))?.split("=").slice(1).join("=")
const command = args[0] === "library" ? "library " + args[1] : args[0]
if (house.fails?.[command]) out(house.fails[command])
if (command === "library find") out({ ok: true, results: house.books.filter((b) => (b.title + "|" + b.authors).toLowerCase().includes(args.at(-1).toLowerCase())) })
if (command === "search") out({ ok: true, count: 1, results: [{ md5: "${MD5}", title: "Salt Road", author: "Ada Quill", ext: "epub" }] })
if (command === "get") { fs.writeFileSync(at("got.json"), JSON.stringify({ title: value("title"), authors: value("author") })); out({ ok: true, file: at("got.epub"), source: { md5: "${MD5}" } }) }
if (command === "library add") {
  const book = { id: 41, ...JSON.parse(fs.readFileSync(at("got.json"), "utf8")) }
  if (!house.loses) fs.writeFileSync(at("house.json"), JSON.stringify({ ...house, books: [...house.books, book] }))
  if (house.dies) process.exit(1)
  out({ ok: true, results: [{ ok: true, already_in_library: false, book }] })
}
out({ ok: false, error: "unknown" })
`

describe("media MCP: books", () => {
  let bundle: string
  const house = (state: Record<string, unknown>) => writeFileSync(join(bundle, "books", "house.json"), JSON.stringify({ books: [], ...state }))
  const calls = (): string[][] => (existsSync(join(bundle, "books", "calls")) ? readFileSync(join(bundle, "books", "calls"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [])
  const call = (name: string, args: Record<string, unknown>) => {
    const env = { ...process.env }
    delete env.SANCTUARY_MEDIA_CREDENTIALS
    const input = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })}\n`
    return JSON.parse(JSON.parse(execFileSync(process.execPath, [join(bundle, "mcp", "media-mcp.mjs")], { input, env, encoding: "utf8" }).trim()).result.content[0].text)
  }
  const find = (query: string, more = {}) => call("media_search", { kind: "book", query, ...more })
  const add = (title: string, more = {}) => call("media_request", { kind: "book", title, ...more })
  const lantern = { id: 7, title: "Paper Lantern: A Novel", authors: "Quill, Ada" }

  beforeEach(() => {
    bundle = join(realpathSync(mkdtempSync(join(tmpdir(), "media-books-"))), "butler.ouro")
    mkdirSync(join(bundle, "mcp"), { recursive: true })
    mkdirSync(join(bundle, "books"))
    copyFileSync(SOURCE, join(bundle, "mcp", "media-mcp.mjs"))
    writeFileSync(join(bundle, "books", "books"), STAND_IN, { mode: 0o755 })
    house({})
  })

  it("says whether a book is there, and offers copies only when it isn't", () => {
    house({ books: [{ id: 8, title: "Paper Lantern", authors: "Someone Else" }, lantern] })
    expect(find("paper lantern", { author: "Ada Quill" })).toMatchObject({ in_library: true, library_matches: [{ id: 7, match: "exact" }, { id: 8, match: "close" }], lookup_candidates: [] })
    expect(find("salt road", { author: "Ada Quill" })).toMatchObject({ in_library: false, library_matches: [], lookup_candidates: [{ kind: "book", md5: MD5, not_in_library: true }] })
    expect(calls().at(-1)).toEqual(["search", "--", "salt road Ada Quill"])
  })

  it("adds a book, and says what it changed from what the library then shows", () => {
    const out = add("Salt Road", { author: "Ada Quill", series: "Roads", series_index: 2, md5: MD5 })
    expect(out).toMatchObject({ kind: "book", approval_state: "added", shelf_state: "available", book: { id: 41 }, changed: ['Added "Salt Road" to the book library.'], note: expect.stringContaining("wasn't sent to anybody's reader") })
    expect(calls().filter((c) => c[1] !== "find" || c[3] === "Salt Road")).toEqual([["library", "find", "--", "Salt Road"], ["get", "--title=Salt Road", "--author=Ada Quill", "--series=Roads", "--index=2", `--md5=${MD5}`], ["library", "add", "--", join(bundle, "books", "got.epub")], ["library", "find", "--", "Salt Road"]])
    expect(find("salt road").in_library).toBe(true)
    house({ loses: true })
    expect(add("Salt Road")).toMatchObject({ shelf_state: "unknown_library_unreadable", note: expect.stringContaining("didn't show it") })
  })

  it("leaves a book that is there alone", () => {
    house({ books: [lantern] })
    expect(add("paper lantern", { author: "Ada Quill" })).toMatchObject({ approval_state: "already_available", book: { id: 7 }, changed: [] })
    expect(calls()).toHaveLength(1)
  })

  it("what somebody types stays one argument", () => {
    const title = "--deliver; touch /tmp/x $(id)"
    add(title)
    expect(calls().filter((c) => c[0] === "library" && c[1] === "find").every((c) => c.length === 4 && c[2] === "--")).toBe(true)
    expect(calls().find((c) => c[0] === "get")).toEqual(["get", `--title=${title}`])
  })

  it("another book with the same start is not the one asked for, and is not a reason to say it is missing", () => {
    house({ books: [{ id: 1, title: "Tidewater: House of Reeds", authors: "Bryn Halloway & Kit Marsh" }] })
    expect(find("Tidewater", { author: "Fern Halloway" })).toMatchObject({ in_library: null, library_matches: [{ id: 1, match: "close" }], note: expect.stringContaining("something close") })
    expect(add("Tidewater", { author: "Fern Halloway" })).toMatchObject({ resolved: false, reason: "which_book", candidates: [{ id: 1 }], changed: [] })
    expect(calls().some((c) => c[0] === "get")).toBe(false)
    expect(add("Tidewater", { author: "Fern Halloway", md5: MD5 })).toMatchObject({ approval_state: "added" })
    expect(find("Tide")).toMatchObject({ in_library: false, library_matches: [{ match: "related" }, { match: "related" }] })
  })

  it.each([
    ["Reed: A Short History of Rivers", "Ada Quill", { title: "Reed", authors: "Ada Quill" }, null],
    ["The Ferryman's Bell", undefined, { title: "The Ferryman\u2019s Bell", authors: "Ada Quill" }, true],
    ["Salt Road", "Ada Quill and Bo Marsh", { title: "Salt Road", authors: "Bo Marsh & Ada Quill" }, true],
    ["Salt Road", "Bo Marsh Jr.", { title: "Salt Road (Roads, #2)", authors: "Marsh, Bo" }, true],
    ["Salt Road", "Quill, Ada", { title: "Salt Road", authors: "Ada Quill" }, true],
    ["Salt Road", "A. Quill", { title: "Salt Road", authors: "Ada Quill" }, true],
    ["Salt Road", "Bo Quill", { title: "Salt Road", authors: "Ada Quill" }, null],
    ["Les Rivieres", undefined, { title: "Les Rivi\u00e8res", authors: "Ada Quill" }, true],
    ["Reeds and Rivers", undefined, { title: "Reeds & Rivers", authors: "Ada Quill" }, true],
    ["Ferry 22", undefined, { title: "Ferry-22", authors: "Ada Quill" }, true],
    ["The Lantern", undefined, { title: "Lantern", authors: "Ada Quill" }, true],
    ["The Lantern", undefined, { title: "The Lantern, or Home by Dark", authors: "Ada Quill" }, null],
    ["Salt Road", undefined, { title: "Salt Road (Graphic Novel)", authors: "Ada Quill" }, null],
    ["Salt Road", "Cy Penn", { title: "Salt Road", authors: "Ada Quill" }, null],
  ])("%s by %s is found as the library spells it", (title, author, book, there) => {
    house({ books: [{ id: 3, ...book }] })
    expect(find(title, author ? { author } : {})).toMatchObject({ in_library: there, library_matches: [{ id: 3 }] })
  })

  it("an add that dies without a word may have worked, and says so", () => {
    house({ dies: true })
    expect(add("Salt Road")).toMatchObject({ error: "books_failed", message: expect.stringMatching(/may or may not have reached/u) })
  })

  it("a library that doesn't answer is not a missing book, and nothing is added blind", () => {
    house({ fails: { "library find": { ok: false, error: "calibre-web is down" } } })
    expect(find("salt road")).toMatchObject({ in_library: null, lookup_candidates: [{ not_in_library: null }], notes: [expect.stringContaining("calibre-web is down")], note: expect.stringContaining("couldn't check") })
    expect(add("Salt Road")).toMatchObject({ error: "books_failed", message: expect.stringMatching(/calibre-web is down\. Nothing was added/u) })
    expect(calls().map((c) => c[0])).toEqual(["library", "search", "library"])
  })

  it("a copy that is refused is said with its reason", () => {
    house({ fails: { "library add": { ok: false, results: [{ ok: false, error: "does not read well" }] } } })
    expect(add("Salt Road")).toMatchObject({ error: "books_failed", message: expect.stringMatching(/does not read well\. Nothing was added/u) })
    house({ fails: { get: { ok: false, error: "no English EPUB found" } } })
    expect(add("Salt Road").message).toContain("no English EPUB found")
  })

  it("arguments that don't fit are refused before anything runs", () => {
    for (const [title, more] of [["", {}], ["Salt Road", { tmdb_id: 4 }], ["Salt Road", { series: "Roads" }], ["Salt Road", { md5: "x" }]] as const) expect(add(title, more), JSON.stringify(more)).toMatchObject({ error: "bad_arguments", message: expect.stringContaining("Nothing was changed") })
    expect(find("x", { genres: ["Drama"] })).toMatchObject({ error: "bad_arguments" })
    expect(calls()).toEqual([])
    writeFileSync(join(bundle, "mcp", "media-credentials.json"), "{}")
    expect(call("media_request", { title: "Salt Road", author: "Ada Quill" })).toMatchObject({ error: "bad_arguments", message: expect.stringContaining('kind: "book"') })
    expect(call("media_search", { query: "Salt Road", author: "Ada Quill" })).toMatchObject({ error: "bad_arguments" })
  })

  it("a house with no books command says so", () => {
    rmSync(join(bundle, "books", "books"))
    for (const out of [find("salt road"), add("Salt Road")]) expect(out).toMatchObject({ error: "no_books_command", message: expect.stringContaining("no books command") })
  })
})

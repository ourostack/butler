#!/usr/bin/env node
// Stand-in for a house's own books command. mode.txt beside it: ok, library-down, search-down, get-fails, add-fails.
const fs = require("fs"), path = require("path"), D = path.dirname(fs.realpathSync(__filename)), [a, b, ...r] = process.argv.slice(2)
const db = () => JSON.parse(fs.readFileSync(`${D}/db.json`, "utf8")), mode = fs.readFileSync(`${D}/mode.txt`, "utf8").trim()
fs.appendFileSync(`${D}/calls.txt`, JSON.stringify(process.argv.slice(2)) + "\n")
const say = (o) => { console.log(JSON.stringify(o)); process.exit(o.ok ? 0 : 1) }, no = (error) => say({ ok: false, error })
const shop = [{ md5: "a".repeat(32), title: "The Copper Tide", authors: "Mina Quill", format: "epub" }, { md5: "b".repeat(32), title: "The Copper Tide", authors: "Mina Quill", format: "pdf" }, { md5: "c".repeat(32), title: "Lanternfall", authors: "Ode Varr", format: "epub" }]
if (a === "library" && mode === "library-down") no("the library did not answer")
const q = r.filter((x) => x !== "--").join(" ").toLowerCase()
if (a === "library" && b === "find") say({ ok: true, results: db().filter((x) => x.title.toLowerCase().includes(q) || x.authors.toLowerCase().includes(q)) })
if (a === "library" && b === "add") { if (mode === "add-fails") no("the library refused the file"); const got = JSON.parse(fs.readFileSync(r.at(-1), "utf8")), all = db(), old = all.find((x) => x.title === got.title && x.authors === got.authors); if (old) say({ ok: true, results: [{ ok: true, already_in_library: true, book: old }] }); const book = { id: all.length + 1, title: got.title, authors: got.authors }; fs.writeFileSync(`${D}/db.json`, JSON.stringify([...all, book])); say({ ok: true, results: [{ ok: true, already_in_library: false, book }] }) }
if (a === "search") { if (mode === "search-down") no("the search did not answer"); const w = [b, ...r].filter((x) => x !== "--").join(" ").toLowerCase(); say({ ok: true, results: shop.filter((x) => w.includes(x.title.toLowerCase().replace(/^the /, ""))) }) }
if (a === "get") { if (mode === "get-fails") no("no copy could be fetched"); const o = Object.fromEntries([b, ...r].map((x) => /^--(\w+)=(.*)$/.exec(x)).filter(Boolean).map((m) => [m[1], m[2]])), hit = shop.find((x) => o.md5 ? x.md5 === o.md5 : x.title.toLowerCase().includes((o.title ?? "").toLowerCase().replace(/^the /, ""))); if (!hit) no("no copy found"); const file = `/tmp/${hit.md5}`; fs.writeFileSync(file, JSON.stringify(hit)); say({ ok: true, file, source: "stand-in" }) }
no("unknown command")

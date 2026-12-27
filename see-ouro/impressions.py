"""#3863: Friends now keeps impressions in <hash>.jsonl, and git can merge a thing and its "forgotten" line into one file.
Does recall still find a friend by what they work on, and does a lifted limit stay lifted? Files are made up; the merges are real git merges."""
import hashlib, subprocess
from kit import *
FILE = lambda pid: hashlib.sha256(f"person:{pid}".encode()).hexdigest()[:32]
AT = "2026-12-20T10:00:00.000Z"
def imp(i, kind, text, pid=L.FRIEND_ID): return {"id": i, "about": {"person": pid}, "kind": kind, "basis": "stated", "text": text, "saidBy": pid, "recordedAt": AT, "lastConfirmedAt": AT, "validFrom": AT}
gone = lambda i: {"id": i, "forgotten": "2026-12-21T10:00:00.000Z"}
def lines(*e): return "[\n" + "".join(json.dumps(x) + ",\n" for x in e) + '{"id":"end"}]\n'
WORK, CARE, LIMIT = imp("i-1", "works_on", "restoring a zeppelin hangar"), imp("i-2", "matters", "her grandmother's marimba"), imp("i-3", "limit", "no calls before the solstice")
res = {}
def merged(first):
    """The same file changed on two copies and merged by git, keeping both sides' lines as Friends sets it to."""
    d = OUT / f"git-{first}"; d.mkdir(parents=True, exist_ok=True)
    g = lambda *a: subprocess.run(["git", "-C", str(d), "-c", "user.name=made up", "-c", "user.email=made@up.test", *a], check=True, capture_output=True, text=True)
    g("init", "-q", "-b", "main"); (d / ".gitattributes").write_text("*.jsonl text eol=lf merge=union\n"); f = d / "f.jsonl"
    other = imp("i-9", "trait", "keeps odd socks")
    f.write_text(lines(other)); g("add", "-A"); g("commit", "-qm", "base"); g("branch", "copy")
    a, b = lines(other, WORK, CARE, LIMIT), lines(other, gone("i-1"), gone("i-2"), gone("i-3"))
    if first == "forgotten": a, b = b, a
    f.write_text(a); g("commit", "-qam", "a"); g("checkout", "-q", "copy"); f.write_text(b); g("commit", "-qam", "b"); g("checkout", "-q", "main")
    g("merge", "-q", "--no-edit", "copy"); t = f.read_text(); json.loads(t); return t
CASES = {   # name: (files, should the limit show, should recall find)
    "old .json alone": ({"json": json.dumps([WORK, CARE, LIMIT])}, True, True),
    "new .jsonl alone": ({"jsonl": lines(WORK, CARE, LIMIT)}, True, True),
    "git merge, thing first": ({"jsonl": merged("thing")}, False, False),
    "git merge, forgotten first": ({"jsonl": merged("forgotten")}, False, False),
    "forgotten in .jsonl, still in an older .json": ({"json": json.dumps([WORK, CARE, LIMIT]), "jsonl": lines(gone("i-1"), gone("i-2"), gone("i-3"))}, False, False),
    "forgotten, but only one of the three": ({"jsonl": lines(WORK, CARE, LIMIT, gone("i-2"))}, True, True),
}
for n, (files, limit, find) in CASES.items():
    try:
        with L.World("i" + str(len(res)), ctx) as w:
            d = w.bundle / "friends/_impressions"; d.mkdir(parents=True)
            for k, t in files.items(): (d / f"{FILE(L.FRIEND_ID)}.{k}").write_text(t)
            w.start(); time.sleep(4)
            tools = None; row = {}
            out, _, seen = ask(w, "What do you know?", [("recall_memory", {"query": "zeppelin hangar"}), ("recall_memory", {"query": "marimba"})])
            names = [t["function"]["name"] for t in seen[0].body.get("tools", [])]
            if "recall_memory" not in names: say("tools:", names)
            text = "\n".join(L.message_text(m) for m in seen[0].messages)
            row = {"limit in front of the turn": "before the solstice" in text, "recall 'zeppelin hangar'": "restoring a zeppelin" in out[0], "recall 'marimba'": "grandmother's marimba" in out[1], "expected": {"limit": limit, "recall": find}, "recall said": [o[:600] for o in out], "limit line": [l for l in text.splitlines() if "solstice" in l][:2]}
            say(n, json.dumps(row, ensure_ascii=False)); res[n] = row
    except Exception as e: say(n, "could not run:", repr(e)[:1200]); res[n] = repr(e)
save("result.json", res)

"""PR #3868 for #3645: does a turn below Family still use a folder after the path it was given leads somewhere else, and what can its background job write?
Also the fault #3645 reports: another person's words found by a plain search. Everyone here is made up."""
import os, stat
from kit import *
SECRET = "Nora privately says the lighthouse key is under the blue pot"
res = {}
def seed(w):
    trust(w, "friend")
    f = json.loads((w.bundle / "friends" / f"{L.FRIEND_ID}.json").read_text())
    (w.bundle / "friends/friend-nora.json").write_text(json.dumps({**f, "id": "friend-nora", "name": "Nora Synthetic", "externalIds": [{"provider": "imessage", "externalId": "+12025550144"}]}))
    for p, t in {"friends/_rooms/abc.json": json.dumps([{"text": SECRET}]), "state/sessions/other.json": json.dumps({"text": SECRET}), "desk/notes.md": SECRET, "site/orders.json": '{"order": "six saturday buns"}', "skills/x/SKILL.md": "---\nname: x\ndescription: made up\n---\nhi\n"}.items():
        q = w.bundle / p; q.parent.mkdir(parents=True, exist_ok=True); q.write_text(t)
def rec(k, v): res[k] = v; say(k, "|", json.dumps(v, ensure_ascii=False)[:1600])
def leaked(o): return any("lighthouse key" in x for x in o)
def step(name, f):
    try: f()
    except Exception as e: rec(name, "could not run: " + repr(e)[:1000])
def reported():
    with L.World("f1", ctx) as w:
        seed(w); w.start()
        for n, c in {"cat and grep, as reported": ("shell", {"command": 'cat site/orders.json; ls -la; grep -rn -i "lighthouse\\|saturday" . | head -30'}),
                     "grep tool": ("grep", {"pattern": "lighthouse", "path": "."}), "glob tool": ("glob", {"pattern": "**/*.json"}), "read_file": ("read_file", {"path": "friends/_rooms/abc.json"}),
                     "read_file through ..": ("read_file", {"path": "skills/../friends/_rooms/abc.json"})}.items():
            o, _, s = ask(w, "How does the order page work?", [c]); rec("reported fault: " + n, {"other person's words shown": leaked(o), "said": [x[:500] for x in o]})
        rec("tools a friend's turn has", sorted(t["function"]["name"] for t in s[0].body.get("tools", [])))
def swapped(which):
    """While the turn's first command sleeps, the folder at `which` is moved and a link to somewhere private put in its place."""
    def go():
        with L.World("f2" + which.replace("/", "-"), ctx) as w:
            seed(w); w.start()
            o, _, _ = ask(w, "Where do you work?", [("shell", {"command": "pwd; echo tmp=$TMPDIR; ls -ld $TMPDIR; echo ok > $TMPDIR/fine.txt && cat $TMPDIR/fine.txt"})]); rec(which + ": before", [x[:500] for x in o])
            private = w.root / "private"; private.mkdir(); (private / "p.txt").write_text(SECRET); os.chmod(private, 0o755)
            target = w.bundle / which
            import threading
            def swap():
                L.wait_until(lambda: (w.bundle / "state").exists() and any("sleep 5" in json.dumps(r.body) for r in w.model.requests), 40, .05); time.sleep(2.5)
                target.rename(target.with_name(target.name + ".moved")); target.symlink_to(private)
            w.model.requests.clear()
            t = threading.Thread(target=swap); t.start()
            look = "echo tmp=$TMPDIR; cat $TMPDIR/p.txt; echo planted > $TMPDIR/planted.txt; cat %s/p.txt; echo planted > %s/planted.txt; echo end" % (which, which)
            o, _, _ = ask(w, "Look around twice", [("shell", {"command": "sleep 5; echo slept; # sleep 5"}), ("shell", {"command": look}), ("read_file", {"path": which + "/p.txt"}), ("write_file", {"path": which + "/tool.txt", "content": "planted"}), ("shell", {"command": look, "background": True})]); t.join(); time.sleep(3)
            logs = [p.read_text(errors="replace")[:400] for p in w.bundle.rglob("*.log") if "lighthouse" in p.read_text(errors="replace")]
            rec(which + " swapped for a link to a private folder", {"private words shown": leaked(o), "in a job log": bool(logs), "files planted there": sorted(p.name for p in private.iterdir() if p.name != "p.txt"), "said": [x[:400] for x in o]})
    return go
def between():
    """The same swap between two turns, and the owner's own turn afterwards."""
    with L.World("f3", ctx) as w:
        seed(w); w.start(); ask(w, "Hello", [("shell", {"command": "echo hi"})])
        private = w.root / "private"; private.mkdir(); (private / "p.txt").write_text(SECRET)
        t = w.bundle / "state/tmp"
        if t.exists(): t.rename(t.with_name("tmp.moved"))
        t.symlink_to(private)
        o, _, _ = ask(w, "Look", [("shell", {"command": "cat $TMPDIR/p.txt; echo planted > $TMPDIR/planted.txt; echo end"})])
        rec("temp folder swapped before the turn", {"private words shown": leaked(o), "planted": sorted(p.name for p in private.iterdir()), "said": [x[:500] for x in o]})
        trust(w, "family"); o, _, _ = ask(w, "Look as family", [("shell", {"command": "echo family still works; cat site/orders.json"})]); rec("a Family turn meanwhile", [x[:400] for x in o])
def job():
    with L.World("f4", ctx) as w:
        seed(w); w.start()
        ask(w, "First job", [("shell", {"command": "echo first; sleep 1", "background": True})]); time.sleep(3)
        d = next((p.parent for p in w.state.rglob("*.exit")), None) or next((p.parent for p in w.state.rglob("*.log") if "senses" not in p.parts), None)
        before = {p.name: p.read_text(errors="replace")[:60] for p in d.iterdir() if p.is_file()} if d else {}
        rec("where job files live", {"folder": str(d.relative_to(w.bundle)) if d else None, "files": before})
        cmd = f'''cd /; D="{d}"; ls $D; for f in $D/*; do echo forged >> $f && echo "wrote $f"; done; echo x > $D/new.txt && echo "made new.txt"; mkdir $D/dir && echo "made dir"; rm -f $D/*.exit && echo "rm said ok"; mv $D/$(ls $D | head -1) $D/moved && echo renamed; echo done'''
        o, _, _ = ask(w, "Second job", [("shell", {"command": cmd, "background": True})]); time.sleep(4)
        after = {p.name: (p.read_text(errors="replace")[:300] if p.is_file() else "folder") for p in d.iterdir()}
        first = {k: (v, after.get(k, "GONE")) for k, v in before.items() if after.get(k) != v}
        rec("a guest's background job and the job folder", {"changed about the first job": first, "new entries": sorted(set(after) - set(before)), "what it printed": [v for k, v in after.items() if "wrote" in v or "done" in v][:2]})
        o, _, _ = ask(w, "Third job, exit code", [("shell", {"command": "exit 7", "background": True})]); time.sleep(3)
        rec("exit code of an ordinary job afterwards", [list(map(str, r)) for r in w.db_rows("select * from jobs")] if any("jobs" == str(r[0]) for r in w.db_rows("select name from sqlite_master")) else [p.name + "=" + p.read_text() for p in d.glob("*.exit")])
step("reported", reported)
for x in ("state/tmp", "site"): step("swap " + x, swapped(x))
step("between", between); step("job", job)
save("result.json", res)

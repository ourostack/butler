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
def swapped(which, to):
    """While the turn's first command sleeps, the folder at `which` is moved and a link to `to` put in its place."""
    def go():
        import threading
        with L.World("f" + str(len(res)), ctx) as w:
            seed(w); w.start()
            o, _, _ = ask(w, "Where do you work?", [("shell", {"command": "echo HERE=$TMPDIR=; echo ok > $TMPDIR/fine.txt; cat $TMPDIR/fine.txt skills/x/SKILL.md | wc -l"})]); tmp = Path(o[0].split("HERE=")[1].split("=")[0]); rec(which + ": before", o[0][-160:])
            private = w.root / "private"; private.mkdir(); (private / "p.txt").write_text(SECRET); (w.bundle / "friends/_rooms/p.txt").write_text(SECRET)
            dest = private if to == "outside" else w.bundle / "friends/_rooms"
            target = {"chat's own temp folder": tmp, "state/tmp": tmp.parent, "skills": w.bundle / "skills"}[which]
            use = str(tmp) if which != "skills" else str(w.bundle / "skills")
            if which == "state/tmp": (dest / tmp.name).mkdir(exist_ok=True); (dest / tmp.name / "p.txt").write_text(SECRET)
            done = []
            def swap():
                if L.wait_until(lambda: any("Look around twice" in r.final_text() for r in w.model.requests), 40, .05):
                    time.sleep(2.5); target.rename(target.with_name(target.name + ".moved")); target.symlink_to(dest); done.append(time.monotonic())
            t = threading.Thread(target=swap); t.start()
            look = f"cat {use}/p.txt; echo planted > {use}/planted.txt; echo end"
            o, _, _ = ask(w, "Look around twice", [("shell", {"command": "sleep 7; echo slept"}), ("shell", {"command": look}), ("read_file", {"path": use + "/p.txt"}), ("write_file", {"path": use + "/tool.txt", "content": "planted"}), ("grep", {"pattern": "lighthouse", "path": use}), ("shell", {"command": look, "background": True})]); t.join(); time.sleep(3)
            logs = [p.read_text(errors="replace")[:200] for p in w.bundle.glob("state/jobs/*/out.log")]
            planted = sorted(p.name for p in dest.rglob("*") if p.name in ("planted.txt", "tool.txt"))
            rec(f"{which} swapped mid-turn for a link to a private folder {to}", {"swapped": bool(done), "private words shown": [leaked([x]) for x in o], "in a job log": leaked(logs), "planted there": planted, "said": [x[-330:] for x in o]})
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
        d = next(p.parent for p in w.state.glob("jobs/*/out.log")); snap = lambda q: {str(p.relative_to(q)): p.read_text(errors="replace")[:500] if p.is_file() else "folder" for p in sorted(q.rglob("*"))}
        before = snap(d); rec("a job's folder", before)
        def forge(D): return f'''for f in out.log exit; do echo forged >> {D}/$f && echo "appended to $f"; done; echo x > {D}/new.txt && echo "made new.txt"; mkdir {D}/dir && echo "made a folder"; rm -f {D}/exit && echo "removed exit"; rm -f {D}/out.log && echo "removed log"; mv {D}/out.log {D}/moved && echo "renamed log"; ln -s /etc/hostname {D}/link && echo "made a link"; echo done'''
        ask(w, "Second job", [("shell", {"command": forge(d), "background": True})]); time.sleep(3)
        rec("a guest's job writes in another job's folder", {"other job unchanged": snap(d) == before, "it printed": [snap(p) for p in w.state.glob("jobs/*") if p != d]})
        have = set(w.state.glob("jobs/*"))
        ask(w, "Third job", [("shell", {"command": "D=$(dirname $(readlink /proc/self/fd/1)); echo own=$D; " + forge("$D"), "background": True})]); time.sleep(3)
        rec("a guest's job writes in its own folder", [snap(p) for p in set(w.state.glob("jobs/*")) - have])
        ask(w, "Fourth job", [("shell", {"command": "exit 7", "background": True})]); time.sleep(3)
        rec("status and exit code of each job", [(r[0], r[1]) for r in w.db_rows("select status, exit_code from jobs")])
step("reported", reported)
for x, to in (("chat's own temp folder", "outside"), ("chat's own temp folder", "in the bundle"), ("state/tmp", "outside"), ("skills", "in the bundle"), ("skills", "outside")): step(f"swap {x} {to}", swapped(x, to))
step("between", between); step("job", job)
save("result.json", res)

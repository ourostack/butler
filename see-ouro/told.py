"""#3739: is the agent told, once, about habits that can't run? The daemon looks at itself about ten minutes after it starts."""
from kit import *
BAD = {"bad-trust.md": ("cadence: 1h\nstatus: active\ntrust: famly", "famly", "family"), "bad-rhythm.md": ("cadence: every other blue moon\nstatus: active", "every other blue moon", "2h"),
       "bad-status.md": ("cadence: 1h\nstatus: actve", "actve", "active")}
t0 = time.monotonic(); res = []
with L.World("told", ctx, habits={f: f"---\ntitle: {f[:-3]}\n{h}\n---\nRun.\n" for f, (h, _, _) in BAD.items()}) as w:
    w.start(); seen = 0
    def heard(when):
        global seen
        time.sleep(4)
        new = [r.final_text() for r in w.model.requests[seen:] if r.final_role() == "user"]; seen = len(w.model.requests)
        about = [t for t in new if any(k in t for k in ("bad-trust", "bad-rhythm", "bad-status")) and "[Habit:" not in t]
        row = {"when": when, "minute": int((time.monotonic() - t0) / 60), "turns about the bad habits": len(about), "names": {k: sum(k in t for t in about) for k in ("bad-trust", "bad-rhythm", "bad-status")}, "text": about}
        res.append(row); say(json.dumps({k: v for k, v in row.items() if k != "text"})); [say("   ", t[-2200:]) for t in about]
    def tell(): return w.run_cli("doctor", "--probe", "--fix", "--json", "--tell", w.bundle.stem, timeout=400)
    heard("just started")
    L.wait_until(lambda: any("bad-trust" in r.final_text() and "[Habit:" not in r.final_text() for r in w.model.requests), 15 * 60, 5)
    heard("by itself, within 15 minutes")
    r = tell(); say("asked again:", r[0] if not isinstance(r, str) else r, str(r[1])[-300:]); heard("the same look again")
    w.restart(); time.sleep(20); tell(); heard("again after a restart")
    for f, (_, a, b) in BAD.items():
        p = w.bundle / "habits" / f; p.write_text(p.read_text().replace(a, b))
    time.sleep(75); tell(); heard("after the files are fixed")
    p = w.bundle / "habits/bad-trust.md"; p.write_text(p.read_text().replace("trust: family", "trust: famly")); time.sleep(75); tell(); heard("broken again later")
    save("doctor.txt", w.run_cli("doctor")[2])
save("result.json", res)

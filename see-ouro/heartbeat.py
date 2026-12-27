"""#3739: does an agent with no heartbeat file get one, and does doctor name what can't run? Three made-up agents at once, 36 minutes."""
import threading, datetime
from kit import *
WEEKLY = "---\ntitle: Weekly tidy\ncadence: 1w\nstatus: active\n---\nTidy up.\n"
HB = "---\ntitle: Heartbeat\ncadence: {c}\nstatus: {s}\n---\n{b}\n"
now = lambda: datetime.datetime.now(datetime.timezone.utc).strftime("%H:%M:%SZ")
t0 = time.monotonic(); res = {}
def look(w, name, when):
    d = w.run_cli("doctor", "--json")[1]; t = w.run_cli("doctor")[2]
    lines = [l for l in t.splitlines() if any(k in l.lower() for k in ("habit", "heartbeat", "wakes", "cadence", "trust"))]
    rows = []
    try:
        cols = [c[1] for c in w.db_rows("pragma table_info(habits)")]
        rows = [dict(zip(cols, map(str, r))) for r in w.db_rows("select * from habits")]
    except Exception as e: rows = [repr(e)]
    runs = [list(map(str, r)) for r in w.db_rows("select inbound_key, status from turn_attempts where inbound_key like 'habit:%'")]
    save(f"{name}-{when}-doctor.txt", t); save(f"{name}-{when}-doctor.json", d)
    res[f"{name} {when}"] = {"at": now(), "doctor says": lines, "habits": rows, "habit turns": runs}
    say(f"{int(time.monotonic()-t0)//60}min", name, when, "| doctor:", lines or "nothing about habits", "| stored:", [{k: v for k, v in r.items() if k in ("id", "status", "cadence", "next_due_ms", "next_due_at", "next_run_at", "due_at")} if isinstance(r, dict) else r for r in rows], "| ran:", runs)
def told(w): return [r.final_text()[-700:] for r in w.model.requests if r.final_role() == "user" and any(k in r.final_text() for k in ("can't run", "cannot run", "trust:", "cadence"))]
def guard(f):
    def g():
        try: f()
        except Exception as e: say(f.__name__, "stopped:", repr(e)[:1500])
    return g
@guard
def missing():
    with L.World("missing", ctx, habits={"weekly-tidy.md": WEEKLY}) as w:
        w.start(); time.sleep(40); look(w, "missing", "at-start")
        time.sleep(12 * 60 - 40); w.restart(); time.sleep(35); look(w, "missing", "after-restart-at-12-min")
        L.wait_until(lambda: any("heartbeat" in str(r) for r in w.db_rows("select inbound_key from turn_attempts")), 23 * 60, 5)
        time.sleep(5); look(w, "missing", "at-the-first-beat")
        beats = [r for r in w.model.requests if "eartbeat" in r.final_text()]
        say("missing: heartbeat turns the model saw:", len(beats), [b.final_text()[-300:] for b in beats[:1]])
@guard
def paused():
    with L.World("paused", ctx, habits={"weekly-tidy.md": WEEKLY, "heartbeat.md": HB.format(c="1m", s="paused", b="Look around.")}) as w:
        w.start(); time.sleep(100); look(w, "paused", "heartbeat-paused")
        (w.bundle / "habits/heartbeat.md").write_text(HB.format(c="1m", s="active", b="Own file: OWNBEAT.")); time.sleep(130); look(w, "paused", "own-file-every-minute")
        say("own file wins, turns carrying its words:", len([r for r in w.model.requests if "OWNBEAT" in r.final_text()]))
        (w.bundle / "habits/heartbeat.md").unlink(); time.sleep(95); look(w, "paused", "file-deleted")
@guard
def broken():
    with L.World("broken", ctx, habits={"bad-trust.md": "---\ntitle: Bad trust\ncadence: 1m\nstatus: active\ntrust: famly\n---\nRun.\n",
        "bad-rhythm.md": "---\ntitle: Bad rhythm\ncadence: every other blue moon\nstatus: active\n---\nRun.\n", "bad-status.md": "---\ntitle: Bad status\ncadence: 1m\nstatus: actve\n---\nRun.\n",
        "good.md": "---\ntitle: Good\ncadence: 1h\nstatus: active\n---\nRun.\n"}) as w:
        w.start(); time.sleep(100); look(w, "broken", "at-start")
        n = len(told(w)); say("broken: times the agent was told:", n, told(w)[:4])
        w.restart(); time.sleep(100); say("broken: told after a restart:", len(told(w)) - n)
        for f, a, b in (("bad-trust.md", "famly", "family"), ("bad-rhythm.md", "every other blue moon", "2h"), ("bad-status.md", "actve", "active")):
            p = w.bundle / "habits" / f; p.write_text(p.read_text().replace(a, b))
        time.sleep(100); look(w, "broken", "after-fixing-the-files")
    with L.World("deaf", ctx, habits={"heartbeat.md": HB.format(c="whenever", s="active", b="Look around.")}) as w:
        w.start(); time.sleep(70); look(w, "deaf", "heartbeat-with-a-rhythm-nobody-can-read")
ts = [threading.Thread(target=f) for f in (missing, paused, broken)]
[t.start() for t in ts]; [t.join() for t in ts]
save("result.json", res)

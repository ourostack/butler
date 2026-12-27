import subprocess
from kit import *
for n in sorted(p.name for p in BIN.iterdir()):
    say("file", n)
for n in ("sense-voice", "sense-imessage"):
    r = subprocess.run([str(BIN / n), "--help"], capture_output=True, text=True)
    save(n + "-help.txt", r.stdout + r.stderr)
with L.World("probe", ctx) as w:
    w.start()
    for name, back in (("p1", 5), ("p2", 90)):
        w.deliver(name, f"Hello from {name}")
        L.wait_until(lambda: w.visible_reply(name), 30)
    code, st, _ = w.run_cli("status", "--json"); save("status.json", st)
    code, d, _ = w.run_cli("doctor", "--json"); save("doctor.json", d)
    code, _, t = w.run_cli("doctor"); save("doctor.txt", t)
    q = w.model.requests[-1]
    save("tools.json", q.body.get("tools")); save("system.txt", q.system_text()); save("final.txt", q.final_text())
    save("schema.txt", "\n".join(str(r[0]) for r in w.db_rows("select sql from sqlite_master")))
    save("inbound.json", [list(map(str, r)) for r in w.db_rows("select * from inbound_journal")])

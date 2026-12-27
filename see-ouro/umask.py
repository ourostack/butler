"""#3610: with a private daemon (umask 077), are files an agent's commands make still 600/700? And do the daemon's own stay private?"""
import os, stat
from kit import *
res = {}
def modes(d):
    return {str(p.relative_to(d)): oct(stat.S_IMODE(p.lstat().st_mode))[2:] for p in sorted(d.rglob("*")) if ".git" not in p.parts} if d.exists() else "missing"
def script(d): return f"mkdir -p {d} && cd {d} && umask && echo hi > made.txt && mkdir -p folder && echo hi > folder/in.sh && git init -q --bare src.x 2>/dev/null; rm -rf src.x; echo finished"
def body(mask, level):
    name = f"{mask:03o}-{level}"
    old = os.umask(mask)
    try:
        with L.World("u" + name, ctx) as w:
            trust(w, level)
            base = w.root / "work"
            if level == "family": (w.bundle / "habits").mkdir(exist_ok=True); (w.bundle / "habits/maker.md").write_text("---\ntitle: Maker\ncadence: 20s\nstatus: active\n---\nMAKER please.\n")
            w.model.add_sequence("maker", lambda q: "MAKER please" in "\n".join(q.all_texts()), [L.Reply(tool_name="shell", tool_args={"command": script(base / "habit")}), L.Reply(text="Made.")])
            w.start()
            r = {}
            if level != "family":
                o, _, _ = ask(w, "Where may you write", [("shell", {"command": "echo HERE=$TMPDIR="})]); base = Path(o[0].split("HERE=")[1].split("=")[0])
            for how, extra in (("foreground", {}), ("background", {"background": True}), ("wake on exit", {"wake_on": "exit", "prompt": "Say it ended."}),
                               ("wake on a line", {"wake_on": "line", "match": "finished", "prompt": "Say it matched."})):
                d = base / how.replace(" ", "-")
                out, _, _ = ask(w, f"Please run it {how}", [("shell", {"command": script(d), **extra})])
                L.wait_until(lambda: (d / "folder" / "in.sh").exists(), 20); time.sleep(1)
                r[how] = {"tool said": [o[:500] for o in out], "modes": modes(d)}
            out, _, _ = ask(w, "Please write a file yourself", [("write_file", {"path": str(base / "by-tool" / "new.txt"), "content": "hi\n"})])
            r["write_file tool (the daemon's own write)"] = {"tool said": [o[:300] for o in out], "modes": modes(base / "by-tool")}
            old = base / "checkout"; old.mkdir(exist_ok=True)
            for n, m in (("plain.txt", 0o644), ("run.sh", 0o755)): (old / n).write_text("one\ntwo\n"); os.chmod(old / n, m)
            ed = [("edit_file", {"path": str(old / n), "old_text": "two", "new_text": "three", "old_string": "two", "new_string": "three"}) for n in ("plain.txt", "run.sh")] + [("write_file", {"path": str(old / "plain.txt"), "content": "all new\n"})]
            before = modes(old); out, _, _ = ask(w, "Please edit two files", ed)
            r["edit_file and write_file on files that were 644 and 755"] = {"tool said": [o[:300] for o in out], "modes": {"before": before, "after": modes(old)}}
            if level == "family": L.wait_until(lambda: (base / "habit/folder/in.sh").exists(), 60); r["a habit's shell"] = {"tool said": [], "modes": modes(base / "habit")}
            time.sleep(1)
            r["state, not 600/700"] = {str(p.relative_to(w.state)): oct(stat.S_IMODE(p.lstat().st_mode))[2:] for p in sorted(w.state.rglob("*"))
                                       if not p.is_symlink() and "tools" not in p.parts and stat.S_IMODE(p.lstat().st_mode) & 0o077}
            keep = [p for p in w.state.rglob("*") if p.suffix in (".db", ".token", ".log", ".exit", ".key") or p.name.endswith((".db-wal", ".db-shm")) or p.name == "daemon.json"]
            r["state, the private ones"] = {str(p.relative_to(w.state)): oct(stat.S_IMODE(p.lstat().st_mode))[2:] for p in sorted(keep)}
            res[name] = r
            for k, v in r.items(): say(name, k, json.dumps(v)[:1500])
    except Exception as e:
        say(name, "could not run:", repr(e)[:1500]); res[name] = repr(e)
    finally: os.umask(old)
for mask, level in ((0o077, "family"), (0o077, "friend"), (0o022, "family")): body(mask, level)
save("result.json", res)

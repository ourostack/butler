"""#3701: do doctor and status leave a late tapback out of the late texts?"""
from kit import *
res = {}
def msg(w, guid, text, late_ms, **more):
    d = L.friend_message(guid, text); d["dateCreated"] = int(time.time() * 1000) - late_ms; d.update(more)
    if not more: w.bb.add_inbound(guid, text)
    st = w.post_webhook({"type": "new-message", "data": d})
    L.wait_until(lambda: w.turn_status(L.imessage_turn_key(guid)) == "completed" or bool(w.db_rows("select 1 from inbound_journal where idempotency_key like ?", (f"%{guid}%",))), 20)
    return st
def flat(v, p=""):
    if isinstance(v, dict): return [x for k, y in v.items() for x in flat(y, f"{p}.{k}")]
    if isinstance(v, list): return [x for i, y in enumerate(v) for x in flat(y, f"{p}[{i}]")]
    return [(p, v)]
def look(w, name):
    n = len(w.model.requests)
    out = {}
    for c in ("doctor", "status"):
        j, t = w.run_cli(c, "--json")[1], w.run_cli(c)[2]
        save(f"{w.label}-{name}-{c}.json", j); save(f"{w.label}-{name}-{c}.txt", t)
        out[c] = [l.strip() for l in t.splitlines() if "late" in l.lower() and "latest" not in l.lower() or "took" in l.lower()]
        out[c + " json"] = {k: v for k, v in flat(j) if "late_imessages" in k or (isinstance(v, str) and " late" in v)}
    out["model asked because of the report"] = len(w.model.requests) - n
    res[f"{w.label} {name}"] = out; say(w.label, "|", name, "|", json.dumps(out, ensure_ascii=False)[:2500])
def tap(code, target, words, emoji=None):
    m = {"associatedMessageGuid": f"p:0/{target}", "associatedMessageType": code, "associatedMessageText": words}
    if emoji: m["associatedMessageEmoji"] = emoji
    return m
with L.World("late", ctx) as w:
    w.start()
    msg(w, "t1", "First made-up text", 5_000); msg(w, "t2", "Second made-up text", 75_000); time.sleep(3)
    look(w, "1 two texts, one 75 s late")
    mine = w.bb.agent_bubbles_after("t2"); target = mine[0].guid if mine else "bb-out-2"
    msg(w, "r1", "Loved “Noted.”", 120_000, **tap(2000, target, "Noted.")); time.sleep(3)
    look(w, "2 and a heart 120 s late")
    msg(w, "r2", "Removed a heart from “Noted.”", 150_000, **tap(3000, target, "Noted.")); time.sleep(2)
    msg(w, "r3", "Reacted 🎉 to “Noted.”", 180_000, **tap(2006, target, "Noted.", "🎉")); time.sleep(2)
    msg(w, "r4", "Laughed at “First made-up text”", 200_000, **tap(2003, "t1", "First made-up text")); time.sleep(3)
    look(w, "3 and a heart taken back, an emoji tapback and one on their own text")
    d = L.friend_message("t2", "Second made-up text, edited"); d["dateCreated"] = int(time.time()*1000) - 240_000; d["dateEdited"] = int(time.time()*1000) - 230_000
    say("edit webhook", w.post_webhook({"type": "updated-message", "data": d})); time.sleep(4)
    look(w, "4 and an edit told 230 s late")
    msg(w, "t3", "Third made-up text", 95_000); time.sleep(3)
    look(w, "5 and another text 95 s late, which should count")
    w.restart(); time.sleep(3); look(w, "6 the same after a restart")
    save("schema.txt", "\n".join(str(r[0]) for r in w.db_rows("select sql from sqlite_master")))
with L.World("onlytap", ctx) as w:
    w.start(); msg(w, "t1", "One made-up text", 2_000); time.sleep(3)
    b = w.bb.agent_bubbles_after("t1"); msg(w, "r1", "Loved “Noted.”", 300_000, **tap(2000, b[0].guid if b else "x", "Noted.")); time.sleep(3)
    look(w, "every text on time, one heart 300 s late")
save("result.json", res)

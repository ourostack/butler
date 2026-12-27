"""#3909 (part of #3703): quick messages read together, the first in a reply thread: how many times does the model read the line that quotes what was answered?"""
from kit import *
res = []
def case(name, msgs):
    with L.World("b" + str(len(res)), ctx) as w:
        w.start()
        for g in ("root1", "root2"):
            w.deliver(g, f"Made-up opener {g}"); L.wait_until(lambda: w.turn_status(L.imessage_turn_key(g)) == "completed", 30)
        n = len(w.model.requests)
        for g, words, t in msgs: w.deliver(g, words, t); time.sleep(0.05)
        L.wait_until(lambda: any(msgs[-1][1] in r.final_text() for r in w.model.requests[n:]), 45); time.sleep(6)
        turns = [r.final_text() for r in w.model.requests[n:] if r.final_role() == "user" and any(m[1] in r.final_text() for m in msgs)]
        row = {"case": name, "turns": len(turns), "each turn: times each quoted opener, each message is there": [
            {**{g: t.count(f"Made-up opener {g}") for g in ("root1", "root2")}, **{m[1]: t.count(m[1]) for m in msgs}} for t in turns], "text": turns}
        res.append(row); say(json.dumps({k: v for k, v in row.items() if k != "text"})); say("   ", json.dumps(turns, ensure_ascii=False)[:1800])
A, B, C, D = "Alpha question", "Bravo question", "Charlie question", "Delta question"
for a in (
    ("one threaded message", [("a", A, "root1")]),
    ("burst, all in one thread", [("a", A, "root1"), ("b", B, "root1")]),
    ("burst, thread then main chat", [("a", A, "root1"), ("b", B, None)]),
    ("burst, thread then another thread", [("a", A, "root1"), ("b", B, "root2")]),
    ("burst, main chat then thread", [("a", A, None), ("b", B, "root1")]),
    ("burst of four, thread, main, second thread, first thread", [("a", A, "root1"), ("b", B, None), ("c", C, "root2"), ("d", D, "root1")]),
):
    try: case(*a)
    except Exception as e: say("could not run:", repr(e)[:900])
save("result.json", res)

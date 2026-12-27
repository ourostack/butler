"""#3703: a message that joins a running turn from elsewhere in the chat: does an answer that copies the reply address it is shown go to the right place?
The model is a script that knows nothing: for each message it copies the last address shown at or before that message, as a careless model would."""
import re, threading
from kit import *
res = []
def addresses(text):
    out = []
    for m in re.finditer(r"reply_to", text):
        i = text.find("{", m.end())
        if 0 <= i - m.end() < 40:
            try: v, n = json.JSONDecoder().raw_decode(text[i:])
            except ValueError: continue
            out.append((m.start(), v))
    return out
def case(name, first, joins, burst=False):
    """first/joins: (guid, words, thread or None). All joins arrive while the first turn's tool runs."""
    with L.World("j" + str(len(res)), ctx) as w:
        w.start()
        for g in ("root1", "root2"):
            w.deliver(g, f"Made-up opener {g}"); L.wait_until(lambda: w.turn_status(L.imessage_turn_key(g)) == "completed", 30)
        msgs = [first] + joins; state = {"n": 0, "sent": set(), "opened": False}
        real = w.model._pick
        shown = {}
        def pick(r):
            text = "\n".join(L.message_text(m) for m in r.messages[1:] if m.get("role") in ("user", "tool"))
            if first[1] not in text: return real(r)
            if not state["opened"] and not burst:
                state["opened"] = True; return L.Reply(tool_name="shell", tool_args={"command": "sleep 7; echo waited"})
            for g, words, _ in msgs:
                at = text.rfind(words)
                if at < 0 or g in state["sent"]: continue
                before = [a for a in addresses(text[: at + len(words)])]
                if not before: continue
                state["sent"].add(g); shown[g] = {"address": before[-1][1], "just before the words": text[max(0, at - 420): at + len(words)]}
                return L.Reply(tool_name="send_message", tool_args={**before[-1][1], "text": f"Answer to {g}", "content": f"Answer to {g}"})
            return L.Reply(text="")
        w.model._pick = pick
        w.deliver(first[0], first[1], first[2])
        if not burst: L.wait_until(lambda: state["opened"], 20); time.sleep(1)
        for g, words, t in joins: w.deliver(g, words, t); time.sleep(0.05 if burst else 0.6)
        L.wait_until(lambda: len(state["sent"]) == len(msgs), 45); time.sleep(6)
        rows = []
        for g, words, t in msgs:
            sends = [b for b in w.bb.snapshot_bubbles() if b.sender == "agent" and f"Answer to {g}" in b.text]
            got = [b.reply_to for b in sends]
            place = {None: "main chat", "root1": "thread 1", "root2": "thread 2"}
            by = {m[0]: m[2] for m in msgs}
            where = [place.get(x) or place.get(by.get(x, "?"), None) and f"{place.get(by.get(x))} (under {x})" or f"under {x}" for x in got]
            rows.append({"message": g, "written in": place[t], "answers sent": len(sends), "landed in": where, "address shown": shown.get(g)})
        ok = all(r["answers sent"] == 1 and ("main chat" in r["landed in"][0]) == (r["written in"] == "main chat") and (r["written in"] == "main chat" or r["written in"] in r["landed in"][0]) for r in rows)
        stray = [b.text for b in w.bb.snapshot_bubbles() if b.sender == "agent" and "Answer to" not in b.text and b.text != "Noted."]
        res.append({"case": name, "right": ok, "rows": rows, "other texts sent": stray})
        say(name, "| RIGHT" if ok else "| WRONG", "|", [(r["message"], r["written in"], "->", r["landed in"]) for r in rows], "other:", stray)
        for r in rows: say("    ", r["message"], json.dumps(r["address shown"], ensure_ascii=False)[:900])
for f in (
    lambda: case("one threaded message", ("a", "Alpha question", "root1"), []),
    lambda: case("one ordinary message", ("a", "Alpha question", None), []),
    lambda: case("main-chat message joins a turn opened in a thread", ("a", "Alpha question", "root1"), [("b", "Bravo question", None)]),
    lambda: case("threaded message joins a main-chat turn", ("a", "Alpha question", None), [("b", "Bravo question", "root1")]),
    lambda: case("message in a second thread joins a turn opened in the first", ("a", "Alpha question", "root1"), [("b", "Bravo question", "root2")]),
    lambda: case("three join: main, thread 2, thread 1", ("a", "Alpha question", "root1"), [("b", "Bravo question", None), ("c", "Charlie question", "root2"), ("d", "Delta question", "root1")]),
    lambda: case("quick burst written in different places", ("a", "Alpha question", "root1"), [("b", "Bravo question", None), ("c", "Charlie question", "root2")], burst=True),
):
    try: f()
    except Exception as e: say("could not run:", repr(e)[:1200])
save("result.json", res)

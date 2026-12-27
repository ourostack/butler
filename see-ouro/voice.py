"""#3862: does the released phone sense notice when the voice model's own transcript isn't the line it was asked to say?
The daemon and sense are the published files. The sense only knows Twilio's real address, so a copy of it has that one
address swapped for a made-up name of the same length that this machine's hosts file points at itself. Nothing leaves the machine and no sound is played."""
import base64, hashlib, hmac, os, re, shutil, socket, struct, subprocess, threading, time, urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from websockets.sync.client import connect
from kit import *

REAL, FAKE = b"https://api.twilio.com", b"http://xapi.twilio.com"
assert len(REAL) == len(FAKE)
raw = (BIN / "sense-voice").read_bytes()
say("Twilio's address appears", raw.count(REAL), "time(s) in the published sense; sha256", hashlib.sha256(raw).hexdigest())
mine = Path("voicebin").resolve(); mine.mkdir(exist_ok=True)
sense_bin = mine / "sense-voice"; sense_bin.write_bytes(raw.replace(REAL, FAKE)); sense_bin.chmod(0o755)

TOKEN, SID, KEY, BASE = "made-up-twilio-token", "AC" + "0" * 32, "made-up-key", "https://voice.example.test"

class Cloud:
    def __init__(s): s.frames, s.sock, s.lock, s.script, s.n, s.active = [], None, threading.Lock(), [], 0, None
    def push(s, ev):
        d = json.dumps(ev).encode(); n = len(d)
        head = b"\x81" + (bytes([n]) if n < 126 else b"\x7e" + struct.pack(">H", n) if n < 65536 else b"\x7f" + struct.pack(">Q", n))
        with s.lock: s.sock.sendall(head + d)
    def on(s, f):
        s.frames.append((time.monotonic(), f))
        if f.get("type") != "response.create": return
        s.n += 1; rid = f"rt-{s.n}"; act = s.script.pop(0) if s.script else {}
        s.active = rid
        s.push({"type": "response.created", "response": {"id": rid, "metadata": f["response"].get("metadata")}})
        for i in range(act.get("frames", 1)):
            s.push({"type": "response.output_audio.delta", "response_id": rid, "item_id": f"it-{rid}", "delta": base64.b64encode(bytes([0x20 + s.n]) * 160).decode()})
        if act.get("hold"): act["hold"].wait(20)
        said = act.get("said")
        part = {"type": "output_audio"}
        if said is not None:
            part["transcript"] = said
            if not act.get("only_done"):
                s.push({"type": "response.output_audio_transcript.delta", "response_id": rid, "item_id": f"it-{rid}", "delta": said})
                s.push({"type": "response.output_audio_transcript.done", "response_id": rid, "item_id": f"it-{rid}", "output_index": 0, "content_index": 0, "transcript": said})
        s.push({"type": "response.done", "response": {"id": rid, "status": act.get("status", "completed"), "metadata": f["response"].get("metadata"),
            "output": [{"id": f"it-{rid}", "type": "message", "role": "assistant", "content": [part]}]}})
C = Cloud()

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(s, *a): pass
    def out(s, code, obj):
        b = json.dumps(obj).encode(); s.send_response(code); s.send_header("Content-Type", "application/json"); s.send_header("Content-Length", str(len(b))); s.send_header("Connection", "close"); s.end_headers(); s.wfile.write(b); s.close_connection = True
    def do_POST(s):
        s.rfile.read(int(s.headers.get("Content-Length") or 0))
        if "transcriptions" in s.path: return s.out(400, {"error": "audio missing"})
        s.out(200, {})
    def do_GET(s):
        if s.headers.get("Upgrade", "").lower() == "websocket":
            acc = base64.b64encode(hashlib.sha1((s.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
            s.wfile.write(f"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: {acc}\r\n\r\n".encode()); s.wfile.flush()
            C.sock = s.connection; s.close_connection = True
            def need(n):
                b = b""
                while len(b) < n:
                    c = s.rfile.read(n - len(b))
                    if not c: raise EOFError
                    b += c
                return b
            try:
                while True:
                    a, b = need(2); n = b & 127
                    if n == 126: n = struct.unpack(">H", need(2))[0]
                    elif n == 127: n = struct.unpack(">Q", need(8))[0]
                    m = need(4) if b & 128 else b"\0" * 4; d = bytes(x ^ m[i % 4] for i, x in enumerate(need(n)))
                    if a & 15 == 8: return
                    if a & 15 == 1: threading.Thread(target=C.on, args=(json.loads(d),), daemon=True).start()
            except (EOFError, OSError): return
        s.out(200, {"incoming_phone_numbers": [{"phone_number": "+12025550199", "voice_url": BASE + "/incoming"}]})
ThreadingHTTPServer.allow_reuse_address = True
threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", 80), H).serve_forever, daemon=True).start()

def telemetry(w): 
    out = []
    for line in (w.logs / "sense-voice.log").read_text(errors="replace").splitlines():
        if "reply_transcript" in line: out.append(line)
    return out

result = []
with L.World("voice", ctx, extra_senses=("voice",)) as w:
    w.start_daemon()
    port = L.free_port(); sec = w.root / "secrets"
    (sec / "tw").write_text(TOKEN); (sec / "ai").write_text(KEY)
    log = (w.logs / "sense-voice.log").open("ab")
    p = subprocess.Popen([str(sense_bin), "--sense-socket", str(w.state / "sense.sock"), "--token-file", str(w.state / "sense-tokens" / "voice.token"),
        "--agent-id", L.AGENT_NAME, "--listen", f"127.0.0.1:{port}", "--public-base-url", BASE, "--twilio-auth-token-file", str(sec / "tw"),
        "--openai-api-key-file", str(sec / "ai"), "--audio-root-dir", str(w.root), "--twilio-account-sid", SID,
        "--azure-endpoint", "http://127.0.0.1:80", "--realtime-model", "rt", "--transcription-model", "ears"], stdout=log, stderr=log, env=w.env)
    ok = L.wait_until(lambda: w.sense_connected("voice"), 30)
    say("phone sense connected:", ok, L.http_request("GET", f"http://127.0.0.1:{port}/health"))

    def dial(sid):
        params = {"CallSid": sid, "From": "+12025550143", "To": "+12025550199"}
        sig = base64.b64encode(hmac.new(TOKEN.encode(), (BASE + "/incoming" + "".join(k + params[k] for k in sorted(params))).encode(), hashlib.sha1).digest()).decode()
        import urllib.request
        q = urllib.request.Request(f"http://127.0.0.1:{port}/incoming", urllib.parse.urlencode(params).encode(), {"X-Twilio-Signature": sig, "Content-Type": "application/x-www-form-urlencoded"})
        twiml = urllib.request.urlopen(q, timeout=20).read().decode()
        tok = re.search(r'name="OuroToken" value="([^"]+)"', twiml).group(1)
        ws = connect(f"ws://127.0.0.1:{port}/media-stream", additional_headers={"Host": "voice.example.test"} if False else None)
        heard = []
        def read():
            try:
                for m in ws:
                    f = json.loads(m); f["_at"] = time.monotonic(); heard.append(f)
                    if f.get("event") == "mark": ws.send(json.dumps({"event": "mark", "streamSid": "MZ" + sid, "mark": f["mark"]}))
            except Exception as e: heard.append({"event": "gone", "why": str(e)})
        ws.send(json.dumps({"event": "connected", "protocol": "Call", "version": "1.0.0"}))
        ws.send(json.dumps({"event": "start", "streamSid": "MZ" + sid, "start": {"callSid": sid, "streamSid": "MZ" + sid, "customParameters": {"OuroToken": tok}}}))
        threading.Thread(target=read, daemon=True).start()
        return ws, heard
    assert L.http_request('GET', f'http://127.0.0.1:{port}/health')[0] == 200, 'the phone sense is not ready'
    ws, heard = dial("CA" + "1" * 32)
    L.wait_until(lambda: any(f["type"] == "session.update" for _, f in C.frames), 20)
    time.sleep(8)   # whatever the agent says as the call connects
    say("model rules so far", [r.final_text()[-200:] for r in w.model.requests][:2])
    LINE = "The bakery opens at nine on Saturday morning."
    cases = [
        ("exact", LINE, {"said": LINE}),
        ("extra word first (Understood.)", LINE, {"said": "Understood. " + LINE}),
        ("extra words last", LINE, {"said": LINE + " Anything else?"}),
        ("one word swapped", LINE, {"said": LINE.replace("nine", "ten")}),
        ("one word dropped", LINE, {"said": LINE.replace(" morning", "")}),
        ("two words swapped round", LINE, {"said": "The bakery at opens nine on Saturday morning."}),
        ("only capitals and punctuation differ", LINE, {"said": "the bakery opens at nine, on saturday morning"}),
        ("curly apostrophe only", "It's nine o'clock.", {"said": "It’s nine o’clock."}),
        ("accents as one character, both sides", "Zoë has the café keys.", {"said": "Zoë has the café keys."}),
        ("accents as two characters in the transcript", "Zoë has the café keys.", {"said": "Zoe\u0308 has the cafe\u0301 keys."}),
        ("accents dropped in the transcript", "Zoë has the café keys.", {"said": "Zoe has the cafe keys."}),
        ("number written as a digit", LINE, {"said": LINE.replace("nine", "9")}),
        ("hyphen", "Your follow-up is at ten.", {"said": "Your follow up is at ten."}),
        ("long dash without spaces", "Nine is fine—see you then.", {"said": "Nine is fine, see you then."}),
        ("transcript three seconds after the audio", LINE, {"said": LINE, "hold": threading.Event(), "slow": True}),
        ("no transcript", LINE, {}),
        ("empty transcript", LINE, {"said": ""}),
        ("transcript only in the final event", LINE, {"said": "Understood. " + LINE, "only_done": True}),
        ("marked incomplete", LINE, {"said": "The bakery", "status": "incomplete"}),
        ("cancelled by the service", LINE, {"said": "The bakery", "status": "cancelled"}),
        ("caller talks over it, late finish", LINE, {"said": "Understood. " + LINE, "hold": threading.Event(), "interrupt": True}),
        ("exact again afterwards", LINE, {"said": LINE}),
    ]
    for i, (name, line, act) in enumerate(cases):
        ask = f"Question number {i}, please?"
        w.model.add_rule(name, L.when_user_ends_with(ask), L.Reply(text=line))
        w.model.rules.insert(0, w.model.rules.pop())
        n0, h0, t0, c0 = C.n, len(heard), len(telemetry(w)), len(C.frames)
        C.script = [act]
        C.push({"type": "conversation.item.input_audio_transcription.completed", "item_id": f"q-{i}", "transcript": ask})
        got = L.wait_until(lambda: C.n > n0, 30)
        if act.get("interrupt"):
            L.wait_until(lambda: any(f.get("event") == "media" for f in heard[h0:]), 5)
            C.push({"type": "input_audio_buffer.speech_started", "item_id": "over"}); time.sleep(2); act["hold"].set()
            time.sleep(1); C.push({"type": "input_audio_buffer.speech_stopped", "item_id": "over"})
            C.push({"type": "conversation.item.input_audio_transcription.completed", "item_id": "over", "transcript": "Oh wait."})
        early = None
        if act.get("slow"):
            time.sleep(3); early = sum(f.get("event") == "media" for f in heard[h0:]); act["hold"].set()
        time.sleep(8 if act.get("interrupt") else 4)
        new = C.frames[c0:]; mine_ = heard[h0:]
        row = {"case": name, "audio already with the caller before the transcript": early, "asked model to speak": C.n - n0,
               "requested line was in the request": any(line in json.dumps(f, ensure_ascii=False) for _, f in new if f["type"] == "response.create"),
               "audio pieces to caller": sum(f.get("event") == "media" for f in mine_), "clear": sum(f.get("event") == "clear" for f in mine_),
               "cancel": sum(f["type"] == "response.cancel" for _, f in new), "said about it": telemetry(w)[t0:]}
        result.append(row); say(json.dumps(row, ensure_ascii=False))
    # words must never be in the log line
    words = [x for x in ("bakery", "Saturday", "Understood", "café", "Zo") if any(x.lower() in t.lower() for t in telemetry(w))]
    say("words of the reply in those log lines:", words or "none")
    save("result.json", result)
    ws.close(); time.sleep(1); p.terminate()
    d = w.run_cli("doctor")[2]; save("doctor.txt", d)
    say("log kinds", sorted({json.loads(l).get("name") or json.loads(l).get("event") for l in (w.logs / "sense-voice.log").read_text().splitlines() if l.startswith("{")} - {None}))

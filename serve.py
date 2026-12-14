"""Vector Evaluator's local server: serves this folder, and relays POST /api/vectorizer-ai to Vectorizer.AI with the key
from the environment or .env (VECTORIZER_AI_KEY, the complete "Basic ..." header, as in Vexel), so the key never reaches
the browser. Production results are cached in .cache/ by the image's hash: importing the same image again is free.
POST /api/vexel?upscale=v4-r1 relays to a running Vexel server (VEXEL_URL, default http://127.0.0.1:3000), cached the
same way: v4-r1 takes minutes an image on a CPU. (Delete .cache/ after changing Vexel to trace again.) If Vexel isn't
running, this server starts it from the vexel folder next to this one (VEXEL_DIR) as already built (npm run start:prod:
nothing in that folder is written), and stops it on exit; its output goes to .cache/vexel.log.

    python3 serve.py [port]      (Windows: python serve.py [port])
"""
import base64
import hashlib
import http.server
import json
import os
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(ROOT, ".cache")
ENDPOINT = "https://api.vectorizer.ai/api/v1/vectorize"
# Vexel's reference settings (vexel: src/modules/upload/vectorizer-ai.service.ts)
FIELDS = {
    "processing.max_colors": "8",
    "output.gap_filler.enabled": "false",
    "output.file_format": "svg",
    "policy.retention_days": "0",
}
MAX_BYTES = 20 * 1024 * 1024
VEXEL_URL = os.environ.get("VEXEL_URL", "http://127.0.0.1:3000").rstrip("/")
VEXEL_DIR = os.environ.get("VEXEL_DIR") or os.path.join(os.path.dirname(ROOT), "vexel")
VEXEL_LOG = os.path.join(CACHE, "vexel.log")
vexel_proc = None  # (the Vexel this server started, if it did)
VEXEL_UPSCALE = {"v4-r1", "v5"}  # (Vexel's model upscalers; tracer=vexel, as Vexel's own page runs them)


def env_value(name):
    value = os.environ.get(name, "")
    if not value:
        try:
            with open(os.path.join(ROOT, ".env"), encoding="utf-8") as f:
                for line in f:
                    m = re.match(rf'\s*{name}\s*=\s*["\']?([^"\'\r\n]*)', line)
                    if m:
                        value = m.group(1)
        except FileNotFoundError:
            pass
    return value.strip()


def api_key():
    value = env_value("VECTORIZER_AI_KEY")
    return value if re.fullmatch(r"Basic [A-Za-z0-9+/]+={0,2}", value) else ""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):  # (a redirect would carry the key to another host)
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def vectorize(image, ctype, mode):
    """-> (status, body bytes, content type[, response headers])"""
    key = api_key()
    if not key:
        return 503, err("Vectorizer.AI isn't set up: put VECTORIZER_AI_KEY=\"Basic ...\" in .env next to serve.py "
                        "(the same value as Vexel's), then restart the server."), "application/json"
    fields = {"mode": mode, **FIELDS}
    cached = os.path.join(CACHE, hashlib.sha256(image + json.dumps(fields, sort_keys=True).encode()).hexdigest() + ".svg")
    if mode == "production" and os.path.exists(cached):
        with open(cached, "rb") as f:
            return 200, f.read(), "image/svg+xml", {"X-Cache": "hit"}
    status, out = relay(ENDPOINT, fields, image, ctype, {"Authorization": key}, "Vectorizer.AI", 180)
    if status != 200:
        return status, out, "application/json"
    svg = out
    data = svg.encode()
    if mode == "production":
        os.makedirs(CACHE, exist_ok=True)
        with open(cached, "wb") as f:
            f.write(data)
    return 200, data, "image/svg+xml"


def relay(url, fields, image, ctype, headers, who, timeout):
    """POST the image and fields as multipart -> (200, svg text) or (status, JSON error bytes)"""
    b = uuid.uuid4().hex
    body = b"".join(
        [f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items()]
        + [f'--{b}\r\nContent-Disposition: form-data; name="image"; filename="artwork.{ctype.split("/")[1]}"\r\n'
           f"Content-Type: {ctype}\r\n\r\n".encode() + image + b"\r\n", f"--{b}--\r\n".encode()]
    )
    req = urllib.request.Request(url, data=body, method="POST", headers={
        **headers, "Content-Type": f"multipart/form-data; boundary={b}"})
    try:
        with OPENER.open(req, timeout=timeout) as r:
            svg = r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        try:
            j = json.loads(e.read(4000))
            detail = j["error"]["message"] if isinstance(j.get("error"), dict) else j.get("message", "")
            detail = "; ".join(detail) if isinstance(detail, list) else str(detail)
        except Exception:
            detail = ""
        return 502, err(f"{who} returned HTTP {e.code}" + (f": {detail}" if detail else "."))
    except Exception:
        return 502, err(f"Couldn't reach {who}.")
    svg = re.sub(r"^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE svg(?:\s+[^<>\[]*)?>)*", "", svg, flags=re.I)
    if not re.match(r"<svg(?:\s|>)", svg):
        return 502, err(f"{who} didn't return an SVG.")
    return 200, svg


# Vexel's queue: serve.py sends it one image at a time, in order. A job whose page went away (a new image imported, the
# tab closed) is dropped before it starts; if it was already running in a Vexel this server started, that Vexel is
# restarted, since Vexel can't cancel a job. GET /api/vexel/queue?job= tells a page its place in line.
vexel_turn = threading.Condition()
vexel_queue = []  # jobs in order; the first is the one Vexel is working on (once it has "started")


def client_gone(sock):
    """has the page closed its connection? (its request is read in full, so a readable socket means it closed)"""
    try:
        readable, _, _ = select.select([sock], [], [], 0)
        return bool(readable) and sock.recv(1, socket.MSG_PEEK) == b""
    except OSError:
        return True


def from_cache(cached):
    with open(cached, "rb") as f:
        data = f.read()
    try:  # (how long Vexel really took, kept beside it: VM-15 and BP-5 time it)
        with open(cached[:-4] + ".ms", encoding="utf-8") as f:
            return 200, data, "image/svg+xml", {"X-Cache": "hit", "X-Elapsed-Ms": str(int(f.read()))}
    except (FileNotFoundError, ValueError):
        return 200, data, "image/svg+xml", {"X-Cache": "hit"}


def vexel(image, ctype, upscale, job_id, sock):
    """-> (status, body bytes, content type[, response headers]), or None when the page went away (nothing to send);
    X-Elapsed-Ms: how long Vexel took, cached or not"""
    fields = {"tracer": "vexel", "upscale": upscale}
    cached = os.path.join(CACHE, "vexel-" + hashlib.sha256(image + json.dumps(fields, sort_keys=True).encode()).hexdigest() + ".svg")
    if os.path.exists(cached):
        return from_cache(cached)
    job = {"id": job_id or uuid.uuid4().hex, "started": None}
    with vexel_turn:
        vexel_queue.append(job)
        while vexel_queue[0] is not job:
            vexel_turn.wait(0.5)
            if client_gone(sock):
                vexel_queue.remove(job)
                vexel_turn.notify_all()
                return None
        job["started"] = time.monotonic()
    try:
        if os.path.exists(cached):  # (the same image, traced for another page while this one waited)
            return from_cache(cached)
        return vexel_run(image, ctype, fields, cached, sock)
    finally:
        with vexel_turn:
            vexel_queue.remove(job)
            vexel_turn.notify_all()


def vexel_run(image, ctype, fields, cached, sock):
    global vexel_proc
    if vexel_proc and vexel_proc.poll() is None:  # (just started: give it time to come up)
        for _ in range(120):
            if vexel_up():
                break
            time.sleep(1)
    # while Vexel works, watch the page: gone, and this server's own Vexel is restarted to drop the job
    done, gone = threading.Event(), threading.Event()

    def watch():
        global vexel_proc
        while not done.wait(1):
            if client_gone(sock):
                gone.set()
                if vexel_proc and vexel_proc.poll() is None:
                    print("Vexel: the page that asked for this image went away; restarting Vexel to drop it", flush=True)
                    stop_vexel(vexel_proc)
                    vexel_proc.wait(15)
                    vexel_proc = start_vexel()
                return

    threading.Thread(target=watch, daemon=True).start()
    t0 = time.monotonic()
    status, out = relay(VEXEL_URL + "/vectorize", fields, image, ctype, {}, "Vexel", 1800)
    done.set()
    ms = str(round((time.monotonic() - t0) * 1000))
    if status != 200:
        if gone.is_set():
            return None
        if b"Couldn't reach" in out:
            out = err(f"Vexel stopped: see .cache/vexel.log next to serve.py." if vexel_proc else
                      f"Vexel isn't running at {VEXEL_URL}, and serve.py couldn't start it (see its window). "
                      "Start it in the vexel folder with npm run start, then import again.")
        return status, out, "application/json"
    data = out.encode()  # (kept even if the page went away: importing that image again is then instant)
    os.makedirs(CACHE, exist_ok=True)
    with open(cached, "wb") as f:
        f.write(data)
    with open(cached[:-4] + ".ms", "w", encoding="utf-8") as f:
        f.write(ms)
    return None if gone.is_set() else (200, data, "image/svg+xml", {"X-Elapsed-Ms": ms})


def vexel_place(job_id):
    """-> {"ahead": jobs before it, "running": seconds Vexel has worked on it, or None}, or None (not in line)"""
    with vexel_turn:
        for i, job in enumerate(vexel_queue):
            if job["id"] == job_id:
                return {"ahead": i, "running": round(time.monotonic() - job["started"]) if job["started"] else None}
    return None


def vexel_up():
    """is something listening on Vexel's port? (not an HTTP request: Vexel doesn't answer while the model runs)"""
    u = urllib.parse.urlparse(VEXEL_URL)
    try:
        with socket.create_connection((u.hostname, u.port or 80), timeout=1):
            return True
    except OSError:
        return False


def start_vexel():
    """start Vexel if it isn't running and can be: -> its process, or None (with the reason printed)"""
    u = urllib.parse.urlparse(VEXEL_URL)
    if vexel_up():
        return print(f"Vexel: already running at {VEXEL_URL}", flush=True)
    if u.hostname not in ("127.0.0.1", "localhost"):
        return print(f"Vexel: not running at {VEXEL_URL} (not this computer: start it there)", flush=True)
    npm = shutil.which("npm")
    missing = (f"no Vexel folder at {VEXEL_DIR} (set VEXEL_DIR)" if not os.path.isfile(os.path.join(VEXEL_DIR, "package.json"))
               else f"run npm ci in {VEXEL_DIR} first" if not os.path.isdir(os.path.join(VEXEL_DIR, "node_modules"))
               else f"Vexel isn't built: run npm run build in {VEXEL_DIR} first" if not os.path.isfile(os.path.join(VEXEL_DIR, "dist", "main.js"))
               else "npm isn't installed (Vexel needs Node.js)" if not npm else "")
    if missing:
        return print(f"Vexel: not started, {missing}. Its panels will say so.", flush=True)
    os.makedirs(CACHE, exist_ok=True)
    log = open(VEXEL_LOG, "a", encoding="utf-8")
    # Mac/Linux: its own process group, so all of npm's children stop with it. Windows: it shares this console, so
    # closing the window or Ctrl+C stops it too
    # (start:prod runs Vexel's existing build: npm run start would rebuild it, writing into the vexel folder)
    proc = subprocess.Popen([npm, "run", "start:prod"], cwd=VEXEL_DIR, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                            env={**os.environ, "PORT": str(u.port or 80)}, start_new_session=os.name != "nt")
    print(f"Vexel: starting from {VEXEL_DIR} (output in .cache/vexel.log); it stops when this server stops", flush=True)
    return proc


def stop_vexel(proc):
    if not proc or proc.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
    else:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass


def err(message):
    return json.dumps({"error": message}).encode()


def ai_review(body):
    """POST /api/ai-review {original: base64 PNG, outputs: {id: base64 PNG}} -> (status, JSON bytes, ctype[, headers]).
    Runs Claude Code on the user's Claude plan (no API charges). Cached by the images, model and prompt."""
    import ai_review as A
    try:
        req = json.loads(body)
        original = base64.b64decode(req["original"], validate=True)
        outputs = {str(k)[:64]: base64.b64decode(v, validate=True) for k, v in req["outputs"].items()}
    except (ValueError, KeyError, TypeError, AttributeError):
        return 400, err("Send {original, outputs} as base64 PNGs."), "application/json"
    if not 1 <= len(outputs) <= 12 or not all(p.startswith(b"\x89PNG") for p in [original, *outputs.values()]):
        return 400, err("Send the original and 1 to 12 outputs as PNGs."), "application/json"
    h = hashlib.sha256(f"{A.MODEL}|{A.PROMPT_VERSION}".encode())
    for k in [None, *sorted(outputs)]:
        h.update((k or "").encode() + b"\0" + (original if k is None else outputs[k]))
    cached = os.path.join(CACHE, f"ai-{h.hexdigest()}.json")
    if os.path.exists(cached):
        with open(cached, "rb") as f:
            return 200, f.read(), "application/json", {"X-Cache": "hit"}
    exe = A.claude_exe()
    if not exe:
        return 503, err("Claude Code isn't installed. Mac: curl -fsSL https://claude.ai/install.sh | bash   Windows (PowerShell): "
                        "irm https://claude.ai/install.ps1 | iex   Then run  claude  once to sign in with your Claude account, and try again."), "application/json"
    try:
        out = A.review(original, outputs, h.hexdigest(), exe)
    except A.ReviewError as e:
        return e.status, err(str(e)), "application/json"
    data = json.dumps(out).encode()
    os.makedirs(CACHE, exist_ok=True)
    with open(cached, "wb") as f:
        f.write(data)
    return 200, data, "application/json"


OCR_MIN_CONF = 60  # (Tesseract's 0-100 confidence: below this a logo's shapes get read as letters)


def ocr(png):
    """POST /api/ocr, a PNG -> {words: [...]}: Tesseract on this computer, free and offline. Sparse-text mode (--psm 11)
    suits logos; only words of 2+ letters or digits read with confidence count."""
    exe = shutil.which("tesseract")
    if not exe:
        return 503, err("Tesseract (free text reader) isn't installed. Mac: brew install tesseract. Windows: install it from "
                        "github.com/UB-Mannheim/tesseract/wiki and tick 'Add to PATH'. Then restart the app."), "application/json"
    try:
        p = subprocess.run([exe, "stdin", "stdout", "--psm", "11", "tsv"], input=png, capture_output=True, timeout=60)
    except subprocess.TimeoutExpired:
        return 504, err("Tesseract took over a minute."), "application/json"
    if p.returncode:
        return 502, err("Tesseract couldn't read the picture: " + p.stderr.decode(errors="replace")[-300:]), "application/json"
    words = []
    for line in p.stdout.decode(errors="replace").splitlines()[1:]:
        cols = line.split("\t")
        if len(cols) == 12 and float(cols[10]) >= OCR_MIN_CONF and len(re.sub(r"[^0-9A-Za-z]", "", cols[11])) >= 2:
            words.append(cols[11])
    return 200, json.dumps({"words": words}).encode(), "application/json"


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send(self, status, body, ctype, headers={}):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        for k, v in headers.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if any(part.startswith(".") for part in path.split("/")):  # (.env, .cache, .git)
            return self.send(404, err("Not found"), "application/json")
        if path == "/api/vectorizer-ai":
            return self.send(200, json.dumps({"configured": bool(api_key())}).encode(), "application/json")
        if path == "/api/vexel/queue":
            job = (urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("job") or [""])[0]
            return self.send(200, json.dumps(vexel_place(job)).encode(), "application/json")
        super().do_GET()

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if url.path not in ("/api/vectorizer-ai", "/api/vexel", "/api/ai-review", "/api/ocr"):
            return self.send(404, err("Not found"), "application/json")
        n = int(self.headers.get("Content-Length") or 0)
        ctype = self.headers.get("Content-Type", "")
        if url.path == "/api/ai-review":
            if not 0 < n <= MAX_BYTES or ctype != "application/json":
                return self.send(400, err("Send JSON of at most 20 MB."), "application/json")
            status, body, out_type, *headers = ai_review(self.rfile.read(n))
            return self.send(status, body, out_type, headers[0] if headers else {})
        if not 0 < n <= MAX_BYTES or not re.fullmatch(r"image/(png|jpeg|webp|gif)", ctype):
            return self.send(400, err("Send a PNG, JPG, WebP or GIF of at most 20 MB."), "application/json")
        if url.path == "/api/ocr":
            return self.send(*ocr(self.rfile.read(n)))
        q =urllib.parse.parse_qs(url.query)
        if url.path == "/api/vexel":
            up = (q.get("upscale") or [""])[0]
            if up not in VEXEL_UPSCALE:
                return self.send(400, err("upscale must be v4-r1 or v5."), "application/json")
            job = (q.get("job") or [""])[0][:64]
            answer = vexel(self.rfile.read(n), ctype, up, job, self.connection)
            if answer is None:  # (the page went away: nothing to send)
                self.close_connection = True
                return
            status, body, out_type, *headers = answer
        else:
            mode = "test" if q.get("mode") == ["test"] else "production"
            status, body, out_type, *headers = vectorize(self.rfile.read(n), ctype, mode)
        self.send(status, body, out_type, headers[0] if headers else {})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Vector Evaluator on http://localhost:{port}/  (Ctrl+C stops it)", flush=True)
    vexel_proc = start_vexel()
    if os.name != "nt":  # (closing the Terminal window, or a kill: stop Vexel too)
        for sig in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, lambda *_: sys.exit(0))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_vexel(vexel_proc)

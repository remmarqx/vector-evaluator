"""Vector Evaluator's local server: serves this folder, and relays POST /api/vectorizer-ai to Vectorizer.AI with the key
from the environment or .env (VECTORIZER_AI_KEY, the complete "Basic ..." header, as in Vexel), so the key never reaches
the browser. Production results are cached in .cache/ by the image's hash: importing the same image again is free.
POST /api/vexel?upscale=v4-r1 relays to a running Vexel server (VEXEL_URL, default http://127.0.0.1:3000), cached the
same way: v4-r1 takes minutes an image on a CPU. (Delete .cache/ after changing Vexel to trace again.) If Vexel isn't
running, this server starts it from the vexel folder next to this one (VEXEL_DIR) as already built (npm run start:prod:
nothing in that folder is written), and stops it on exit; its output goes to .cache/vexel.log.
POST /api/vexel-api?method=N relays to Vexel's evaluator API (VEXEL_API_URL, default http://127.0.0.1:3001; started the
same way with npm run start:api once Vexel is built with it), one method per request, always fresh (cache=false) and
not cached here: a method ID can mean a different method another day. GET /api/vexel-api/methods lists the IDs Vexel
accepts right now, with the names from its own docs/vexel-api.md, so nothing here hardcodes the 13.

    python3 serve.py [port]      (Windows: python serve.py [port])
"""
import base64
import hashlib
import http.server
import json
import os
import platform
import re
import select
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from contextlib import closing

ROOT = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(ROOT, ".cache")
ENDPOINT = "https://api.vectorizer.ai/api/v1/vectorize"
# the production payload (from Nico, Dec 16): unlimited colors, gap filler on, SVG, nothing kept on their side
FIELDS = {
    "processing.max_colors": "0",
    "output.gap_filler.enabled": "true",
    "output.file_format": "svg",
    "policy.retention_days": "0",
}
MAX_BYTES = 20 * 1024 * 1024
MAX_REPORT_BYTES = 120 * 1024 * 1024  # (a report keeps pictures of every result in both modes: 17 engines pass 20 MB)
VEXEL_URL = os.environ.get("VEXEL_URL", "http://127.0.0.1:3000").rstrip("/")
VEXEL_DIR = os.environ.get("VEXEL_DIR") or os.path.join(os.path.dirname(ROOT), "vexel")
VEXEL_LOG = os.path.join(CACHE, "vexel.log")
VEXEL_API_URL = os.environ.get("VEXEL_API_URL", "http://127.0.0.1:3001").rstrip("/")  # (v4-r1's server keeps 3000)
VEXEL_API_LOG = os.path.join(CACHE, "vexel-api.log")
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
    status, out, *_ = relay(ENDPOINT, fields, image, ctype, {"Authorization": key}, "Vectorizer.AI", 180)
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
    """POST the image and fields as multipart -> (200, svg text, response headers) or (status, JSON error bytes)"""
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
            svg, got = r.read().decode("utf-8"), r.headers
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
    return 200, svg, got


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
    status, out, *_ = relay(VEXEL_URL + "/vectorize", fields, image, ctype, {}, "Vexel", 1800)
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


def vexel_up(url=VEXEL_URL):
    """is something listening on Vexel's port? (not an HTTP request: Vexel doesn't answer while the model runs)"""
    u = urllib.parse.urlparse(url)
    try:
        with socket.create_connection((u.hostname, u.port or 80), timeout=1):
            return True
    except OSError:
        return False


def start_vexel(url=VEXEL_URL, script="start:prod", built="main.js", log_path=VEXEL_LOG, who="Vexel"):
    """start Vexel (or its API) if it isn't running and can be: -> its process, or None (with the reason printed)"""
    u = urllib.parse.urlparse(url)
    if vexel_up(url):
        return print(f"{who}: already running at {url}", flush=True)
    if u.hostname not in ("127.0.0.1", "localhost"):
        return print(f"{who}: not running at {url} (not this computer: start it there)", flush=True)
    npm = shutil.which("npm")
    missing = (f"no Vexel folder at {VEXEL_DIR} (set VEXEL_DIR)" if not os.path.isfile(os.path.join(VEXEL_DIR, "package.json"))
               else f"run npm ci in {VEXEL_DIR} first" if not os.path.isdir(os.path.join(VEXEL_DIR, "node_modules"))
               else f"not built: run npm run build in {VEXEL_DIR} first" if not os.path.isfile(os.path.join(VEXEL_DIR, "dist", built))
               else "npm isn't installed (Vexel needs Node.js)" if not npm else "")
    if missing:
        return print(f"{who}: not started, {missing}. Its panels will say so.", flush=True)
    os.makedirs(CACHE, exist_ok=True)
    log = open(log_path, "a", encoding="utf-8")
    # Mac/Linux: its own process group, so all of npm's children stop with it. Windows: it shares this console, so
    # closing the window or Ctrl+C stops it too
    # (start:prod runs Vexel's existing build: npm run start would rebuild it, writing into the vexel folder)
    # v4-r1's model on an Apple Silicon Mac's GPU and Neural Engine (Vexel's VEXEL_SR_PROVIDER, off unless set there):
    # 10-15x faster, output within 3/255. VEXEL_SR_PROVIDER=cpu in .env keeps the CPU; a Vexel without it ignores it
    sr = env_value("VEXEL_SR_PROVIDER") or ("coreml" if sys.platform == "darwin" and platform.machine() == "arm64" else "")
    proc = subprocess.Popen([npm, "run", script], cwd=VEXEL_DIR, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                            env={**os.environ, "PORT": str(u.port or 80), **({"VEXEL_SR_PROVIDER": sr} if sr else {})},
                            start_new_session=os.name != "nt")
    print(f"{who}: starting from {VEXEL_DIR} (output in .cache/{os.path.basename(log_path)}); it stops when this server stops", flush=True)
    return proc


def vexel_api_methods():
    """GET /api/vexel-api/methods -> {"methods": [{"id", "name", "description"}]}: the IDs Vexel's API accepts right now
    (its answer to an unknown ID lists them), named from Vexel's own docs/vexel-api.md, so a changed set shows up here"""
    b = uuid.uuid4().hex
    req = urllib.request.Request(VEXEL_API_URL + "/v1/vectorize", method="POST",
                                 data=f'--{b}\r\nContent-Disposition: form-data; name="methodId"\r\n\r\n0\r\n--{b}--\r\n'.encode(),
                                 headers={"Content-Type": f"multipart/form-data; boundary={b}"})
    try:
        OPENER.open(req, timeout=10)
        ids = []
    except urllib.error.HTTPError as e:
        try:
            ids = [int(i) for i in json.loads(e.read(4000)).get("allowedMethodIds", [])]
        except (ValueError, TypeError, AttributeError):
            ids = []
    except Exception:
        return 503, err(f"Vexel's API isn't running at {VEXEL_API_URL}. In the vexel folder: npm run build, then "
                        "npm run start:api (or restart this app, which starts it once it's built)."), "application/json"
    if not ids:
        return 502, err("Vexel's API didn't list its methods."), "application/json"
    names = {}
    try:  # (| 3 | Opacity layers | Builds masks from … | Built in · PNG with alpha |)
        with open(os.path.join(VEXEL_DIR, "docs", "vexel-api.md"), encoding="utf-8") as f:
            for m in re.finditer(r"^\| (\d+) \| ([^|]+?) \| ([^|]+?) \|", f.read(), re.M):
                names[int(m.group(1))] = (m.group(2), m.group(3))
    except OSError:
        pass
    methods = [{"id": i, "name": names.get(i, (f"Method {i}", ""))[0], "description": names.get(i, ("", ""))[1]} for i in ids]
    return 200, json.dumps({"methods": methods}).encode(), "application/json"


def vexel_api(image, ctype, method):
    """POST /api/vexel-api?method=N -> the SVG, with X-Vexel-Label (what Vexel says it ran) and X-Elapsed-Ms. Fresh every
    time (cache=false, as the VEXEL API tab asks for scoring); a 422 is an input rejection, never scored"""
    if not re.fullmatch(r"[1-9]\d{0,2}", method):
        return 400, err("Pick a Vexel API method."), "application/json"
    t0 = time.monotonic()
    status, out, *got = relay(VEXEL_API_URL + "/v1/vectorize", {"methodId": method, "cache": "false"}, image, ctype, {}, "Vexel's API", 600)
    ms = str(round((time.monotonic() - t0) * 1000))
    if status != 200:
        if b"Couldn't reach" in out:
            return 503, err(f"Vexel's API isn't running at {VEXEL_API_URL}: see .cache/vexel-api.log next to serve.py."), "application/json"
        if b"HTTP 422" in out:
            why = json.loads(out)["error"].split(": ", 1)[-1]
            return 422, err(f"Input rejected by this method ({why}). Recorded as a rejection, not scored."), "application/json"
        if b"HTTP 429" in out:
            return 429, err("Vexel's API is busy with other images; pick the method again in a moment."), "application/json"
        return status, out, "application/json"
    h = got[0]
    if h.get("X-Vexel-Method-Id") != method:  # (never score a different method than the one asked for)
        return 502, err(f"Vexel ran method {h.get('X-Vexel-Method-Id')} instead of {method}: not scored."), "application/json"
    ran = [h.get("X-Vexel-Tracer"), h.get("X-Vexel-Preset"), h.get("X-Vexel-Upscaler")]
    label = " / ".join(dict.fromkeys(x for x in ran if x))  # (tracer, preset, upscaler, each once; headers are ASCII)
    return 200, out.encode(), "image/svg+xml", {"X-Elapsed-Ms": ms, "X-Vexel-Label": label}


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


REPORTS_DB = os.path.join(ROOT, ".data", "reports.db")  # (a dot folder: never served as a file)
REPORT_ID = re.compile(r"\d{8}-\d{6}-[0-9a-f]{6}")
REPORT_KINDS = ("import", "set", "image")  # (image: one image of a set, its full report; listed only through its set)


def reports_db():
    """the reports database (SQLite: built into Python, one file); made on first use"""
    os.makedirs(os.path.dirname(REPORTS_DB), exist_ok=True)
    db = sqlite3.connect(REPORTS_DB, timeout=10)
    db.execute("""CREATE TABLE IF NOT EXISTS reports (id TEXT PRIMARY KEY, made TEXT NOT NULL, kind TEXT NOT NULL,
        images TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, html TEXT NOT NULL)""")
    if "best" not in [c[1] for c in db.execute("PRAGMA table_info(reports)")]:  # (databases made before it)
        db.execute("ALTER TABLE reports ADD COLUMN best TEXT NOT NULL DEFAULT ''")
    if "parent" not in [c[1] for c in db.execute("PRAGMA table_info(reports)")]:  # (a set image's set; archived and deleted with it)
        db.execute("ALTER TABLE reports ADD COLUMN parent TEXT NOT NULL DEFAULT ''")
    return db


def save_report(raw):
    """a finished report, kept: the page and what the Reports page lists ({id, made, kind, images: [{name, top}]})"""
    try:
        d = json.loads(raw)
        html, images, kind = d["html"], d["images"], d["kind"]
        ok = (isinstance(html, str) and html.startswith("<!doctype html>") and kind in REPORT_KINDS and isinstance(images, list)
              and 0 < len(images) <= 1000
              and isinstance(d.get("best", ""), str)
              and all(isinstance(i, dict) and isinstance(i.get("name"), str) and isinstance(i.get("top", ""), str)
                      and (i.get("score") is None or isinstance(i["score"], (int, float)))
                      and (i.get("part") is None or (isinstance(i["part"], str) and REPORT_ID.fullmatch(i["part"]))) for i in images))
    except (ValueError, KeyError, TypeError):
        ok = False
    if not ok:
        return 400, err("Send JSON: {html, kind: import, set or image, best, images: [{name, top, score, part}]}."), "application/json"
    now = time.gmtime()
    meta = {"id": time.strftime("%Y%m%d-%H%M%S-", now) + uuid.uuid4().hex[:6], "made": time.strftime("%Y-%m-%dT%H:%M:%SZ", now),
            "kind": kind, "best": d.get("best", "")[:300], "archived": False,
            "images": [{"name": i["name"][:200], "top": i.get("top", "")[:200], "score": i.get("score"),
                        **({"part": i["part"]} if kind == "set" and i.get("part") else {})} for i in images]}
    with closing(reports_db()) as db, db:
        db.execute("INSERT INTO reports (id, made, kind, images, best, html) VALUES (?, ?, ?, ?, ?, ?)",
                   (meta["id"], meta["made"], kind, json.dumps(meta["images"]), meta["best"], html))
        parts = [i["part"] for i in meta["images"] if i.get("part")]  # (a set's images' own reports now belong to it)
        db.executemany("UPDATE reports SET parent = ? WHERE id = ? AND kind = 'image'", [(meta["id"], x) for x in parts])
    return 200, json.dumps(meta).encode(), "application/json"


def list_reports():
    with closing(reports_db()) as db:
        rows = db.execute("SELECT id, made, kind, images, archived, best FROM reports WHERE kind != 'image' ORDER BY made DESC, id DESC").fetchall()
    out = [{"id": i, "made": m, "kind": k, "images": json.loads(im), "archived": bool(a), "best": b} for i, m, k, im, a, b in rows]
    return 200, json.dumps(out).encode(), "application/json"


OUTCOMES = {}  # (report id -> its outcomes: a report never changes, so each is read once)
REPORT_DATA = re.compile(r'<script type="application/json" id="evaluator-data">(.*?)</script>', re.S)


def report_outcomes():
    """every output of every report that isn't archived, for the Reports page's Methods view (newest report first):
    [{report, kind, made, image, engine, method, mode, accuracy, combined, verdict, error}]"""
    with closing(reports_db()) as db:
        ids = db.execute("SELECT id, kind, made FROM reports WHERE archived = 0 AND kind != 'image' ORDER BY made DESC, id DESC").fetchall()
        for rid, kind, made in ids:
            if rid in OUTCOMES:
                continue
            m = REPORT_DATA.search(db.execute("SELECT html FROM reports WHERE id = ?", (rid,)).fetchone()[0])
            try:
                d = json.loads(m.group(1)) if m else {}
            except ValueError:
                d = {}
            rows = []
            for im in d.get("images", [d] if "outputs" in d else []):
                for o in im.get("outputs", []):
                    rows.append({"report": rid, "kind": kind, "made": made, "image": im.get("image", ""), "engine": o.get("engine"),
                                 "benchmark": bool(o.get("benchmark")), "method": (o.get("method") or "").split(" (ran")[0] or None,
                                 "mode": "removed" if str(o.get("mode", "")).endswith("removed") else "kept",
                                 "accuracy": o.get("accuracy"), "combined": (o.get("ranking") or {}).get("combined"),
                                 "verdict": o.get("verdict"), "error": o.get("error")})
            OUTCOMES[rid] = rows
    return 200, json.dumps([x for rid, _, _ in ids for x in OUTCOMES[rid]]).encode(), "application/json"


def report_page(rid):
    with closing(reports_db()) as db:
        row = db.execute("SELECT html FROM reports WHERE id = ?", (rid,)).fetchone()
    return (200, row[0].encode(), "text/html; charset=utf-8") if row else (404, err("No such report (deleted?)."), "application/json")


def change_report(rid, raw):
    """archive or unarchive: {"archived": true/false}; raw None deletes it for good"""
    with closing(reports_db()) as db, db:
        if raw is None:
            n = db.execute("DELETE FROM reports WHERE id = ?", (rid,)).rowcount
            db.execute("DELETE FROM reports WHERE parent = ?", (rid,))  # (a set's images' own reports go with it)
            OUTCOMES.pop(rid, None)
        else:
            try:
                archived = json.loads(raw)["archived"]
            except (ValueError, KeyError, TypeError):
                archived = None
            if not isinstance(archived, bool):
                return 400, err('Send JSON: {"archived": true or false}.'), "application/json"
            n = db.execute("UPDATE reports SET archived = ? WHERE id = ? OR parent = ?", (int(archived), rid, rid)).rowcount
    return (200, b"{}", "application/json") if n else (404, err("No such report."), "application/json")


# Blind ratings: people rate a recorded image's outputs 1-5 without seeing which method made them (blind-rating.html),
# to check Claude's blind rating against people's. Kept in the reports database, apart from the reports (a report deleted
# keeps its ratings: they're people's work, and each carries Claude's rating at the time for the comparison).
RATING_OUTPUT = re.compile(r"[a-z0-9-]{1,80}")


def ratings_db():
    db = reports_db()
    db.execute("""CREATE TABLE IF NOT EXISTS ratings (rater TEXT NOT NULL, report TEXT NOT NULL, output TEXT NOT NULL,
        made TEXT NOT NULL, image TEXT NOT NULL, engine TEXT NOT NULL, mode TEXT NOT NULL, rating INTEGER NOT NULL,
        same_logo INTEGER NOT NULL, note TEXT NOT NULL, claude REAL, claude_same INTEGER, PRIMARY KEY (rater, report, output))""")
    return db


def list_ratings():
    with closing(ratings_db()) as db:
        rows = db.execute("SELECT rater, report, output, made, image, engine, mode, rating, same_logo, note, claude, claude_same FROM ratings ORDER BY made").fetchall()
    keys = ("rater", "report", "output", "made", "image", "engine", "mode", "rating", "sameLogo", "note", "claude", "claudeSameLogo")
    return 200, json.dumps([{**dict(zip(keys, r)), "sameLogo": bool(r[8]), "claudeSameLogo": None if r[11] is None else bool(r[11])} for r in rows]).encode(), "application/json"


def save_ratings(raw):
    """one rater's ratings of one report's outputs: {rater, report, image, ratings: [{output, engine, mode, rating 1-5,
    sameLogo, note, claude, claudeSameLogo}]} (claude: Claude's rating of it then); rating an output again replaces the earlier rating"""
    try:
        d = json.loads(raw)
        rater, rid, image, rows = d["rater"].strip(), d["report"], d["image"], d["ratings"]
        ok = (0 < len(rater) <= 60 and REPORT_ID.fullmatch(rid) and isinstance(image, str) and len(image) <= 200
              and isinstance(rows, list) and 0 < len(rows) <= 200
              and all(isinstance(x, dict) and isinstance(x.get("output"), str) and RATING_OUTPUT.fullmatch(x["output"])
                      and isinstance(x.get("engine"), str) and len(x["engine"]) <= 120 and x.get("mode") in ("removed", "preserved")
                      and x.get("rating") in (1, 2, 3, 4, 5) and isinstance(x.get("sameLogo"), bool)
                      and isinstance(x.get("note", ""), str) and len(x.get("note", "")) <= 500
                      and (x.get("claude") is None or (isinstance(x["claude"], (int, float)) and 1 <= x["claude"] <= 5))
                      and (x.get("claudeSameLogo") is None or isinstance(x["claudeSameLogo"], bool)) for x in rows))
    except (ValueError, KeyError, TypeError, AttributeError):
        ok = False
    if not ok:
        return 400, err("Send JSON: {rater, report, image, ratings: [{output, engine, mode, rating: 1-5, sameLogo, note, claude}]}."), "application/json"
    made = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    with closing(ratings_db()) as db, db:
        db.executemany("INSERT OR REPLACE INTO ratings VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                       [(rater, rid, x["output"], made, image, x["engine"], x["mode"], x["rating"], int(x["sameLogo"]), x.get("note", ""), x.get("claude"),
                         None if x.get("claudeSameLogo") is None else int(x["claudeSameLogo"])) for x in rows])
    return 200, json.dumps({"saved": len(rows)}).encode(), "application/json"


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
        if path == "/api/reports":
            return self.send(*list_reports())
        if path == "/api/reports/outcomes":
            return self.send(*report_outcomes())
        if path == "/api/ratings":
            return self.send(*list_ratings())
        if path.startswith("/api/reports/") and REPORT_ID.fullmatch(path[13:]):
            return self.send(*report_page(path[13:]))
        if path == "/api/vexel-api/methods":
            return self.send(*vexel_api_methods())
        if path == "/api/vexel/queue":
            job = (urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("job") or [""])[0]
            return self.send(200, json.dumps(vexel_place(job)).encode(), "application/json")
        super().do_GET()

    def do_DELETE(self):
        path = urllib.parse.urlparse(self.path).path
        if path.startswith("/api/reports/") and REPORT_ID.fullmatch(path[13:]):
            return self.send(*change_report(path[13:], None))
        self.send(404, err("Not found"), "application/json")

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        rid = url.path[13:] if url.path.startswith("/api/reports/") else None
        if rid is not None:  # (archive or unarchive one report)
            n = int(self.headers.get("Content-Length") or 0)
            if not REPORT_ID.fullmatch(rid) or not 0 < n <= 1000 or self.headers.get("Content-Type") != "application/json":
                return self.send(400, err("Send JSON to /api/reports/<id>."), "application/json")
            return self.send(*change_report(rid, self.rfile.read(n)))
        if url.path == "/api/ratings":
            n = int(self.headers.get("Content-Length") or 0)
            if not 0 < n <= 200_000 or self.headers.get("Content-Type") != "application/json":
                return self.send(400, err("Send JSON of at most 200 KB."), "application/json")
            return self.send(*save_ratings(self.rfile.read(n)))
        if url.path not in ("/api/vectorizer-ai", "/api/vexel", "/api/vexel-api", "/api/ai-review", "/api/ocr", "/api/reports"):
            return self.send(404, err("Not found"), "application/json")
        n = int(self.headers.get("Content-Length") or 0)
        ctype = self.headers.get("Content-Type", "")
        if url.path in ("/api/ai-review", "/api/reports"):
            limit = MAX_REPORT_BYTES if url.path == "/api/reports" else MAX_BYTES
            if not 0 < n <= limit or ctype != "application/json":
                return self.send(400, err(f"Send JSON of at most {limit // 1024 // 1024} MB."), "application/json")
            if url.path == "/api/reports":
                return self.send(*save_report(self.rfile.read(n)))
            status, body, out_type, *headers = ai_review(self.rfile.read(n))
            return self.send(status, body, out_type, headers[0] if headers else {})
        if not 0 < n <= MAX_BYTES or not re.fullmatch(r"image/(png|jpeg|webp|gif)", ctype):
            return self.send(400, err("Send a PNG, JPG, WebP or GIF of at most 20 MB."), "application/json")
        if url.path == "/api/ocr":
            return self.send(*ocr(self.rfile.read(n)))
        if url.path == "/api/vexel-api":
            return self.send(*vexel_api(self.rfile.read(n), ctype, (urllib.parse.parse_qs(url.query).get("method") or [""])[0]))
        q = urllib.parse.parse_qs(url.query)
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
    with closing(reports_db()) as db:  # (the reports database: a file on disk, kept when the app stops)
        n, archived = db.execute("SELECT COUNT(*), COALESCE(SUM(archived), 0) FROM reports").fetchone()
    print(f"Reports database: {REPORTS_DB} ({n} reports, {archived} archived)", flush=True)
    vexel_proc = start_vexel()
    vexel_api_proc = start_vexel(VEXEL_API_URL, "start:api", "api.js", VEXEL_API_LOG, "Vexel API")
    if os.name != "nt":  # (closing the Terminal window, or a kill: stop Vexel too)
        for sig in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, lambda *_: sys.exit(0))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        stop_vexel(vexel_proc)
        stop_vexel(vexel_api_proc)

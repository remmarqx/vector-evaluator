"""Vector Evaluator's local server: serves this folder, and relays POST /api/vectorizer-ai to Vectorizer.AI with the key
from the environment or .env (VECTORIZER_AI_KEY, the complete "Basic ..." header, as in Vexel), so the key never reaches
the browser. Production results are cached in .cache/ by the image's hash: importing the same image again is free.

    python3 serve.py [port]      (Windows: python serve.py [port])
"""
import hashlib
import http.server
import json
import os
import re
import sys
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


def api_key():
    value = os.environ.get("VECTORIZER_AI_KEY", "")
    if not value:
        try:
            with open(os.path.join(ROOT, ".env"), encoding="utf-8") as f:
                for line in f:
                    m = re.match(r'\s*VECTORIZER_AI_KEY\s*=\s*["\']?([^"\'\r\n]*)', line)
                    if m:
                        value = m.group(1)
        except FileNotFoundError:
            pass
    value = value.strip()
    return value if re.fullmatch(r"Basic [A-Za-z0-9+/]+={0,2}", value) else ""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):  # (a redirect would carry the key to another host)
        return None


OPENER = urllib.request.build_opener(NoRedirect)


def vectorize(image, ctype, mode):
    """-> (status, body bytes, content type[, cached])"""
    key = api_key()
    if not key:
        return 503, err("Vectorizer.AI isn't set up: put VECTORIZER_AI_KEY=\"Basic ...\" in .env next to serve.py "
                        "(the same value as Vexel's), then restart the server."), "application/json"
    fields = {"mode": mode, **FIELDS}
    cached = os.path.join(CACHE, hashlib.sha256(image + json.dumps(fields, sort_keys=True).encode()).hexdigest() + ".svg")
    if mode == "production" and os.path.exists(cached):
        with open(cached, "rb") as f:
            return 200, f.read(), "image/svg+xml", True
    b = uuid.uuid4().hex
    body = b"".join(
        [f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode() for k, v in fields.items()]
        + [f'--{b}\r\nContent-Disposition: form-data; name="image"; filename="artwork.{ctype.split("/")[1]}"\r\n'
           f"Content-Type: {ctype}\r\n\r\n".encode() + image + b"\r\n", f"--{b}--\r\n".encode()]
    )
    req = urllib.request.Request(ENDPOINT, data=body, method="POST", headers={
        "Authorization": key, "Content-Type": f"multipart/form-data; boundary={b}"})
    try:
        with OPENER.open(req, timeout=180) as r:
            svg = r.read().decode("utf-8")
    except urllib.error.HTTPError as e:
        try:
            detail = json.loads(e.read(4000))["error"]["message"]
        except Exception:
            detail = ""
        return 502, err(f"Vectorizer.AI returned HTTP {e.code}" + (f": {detail}" if detail else ".")), "application/json"
    except Exception:
        return 502, err("Couldn't reach Vectorizer.AI."), "application/json"
    svg = re.sub(r"^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->|<!DOCTYPE svg(?:\s+[^<>\[]*)?>)*", "", svg, flags=re.I)
    if not re.match(r"<svg(?:\s|>)", svg):
        return 502, err("Vectorizer.AI didn't return an SVG."), "application/json"
    data = svg.encode()
    if mode == "production":
        os.makedirs(CACHE, exist_ok=True)
        with open(cached, "wb") as f:
            f.write(data)
    return 200, data, "image/svg+xml"


def err(message):
    return json.dumps({"error": message}).encode()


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
        super().do_GET()

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        url = urllib.parse.urlparse(self.path)
        if url.path != "/api/vectorizer-ai":
            return self.send(404, err("Not found"), "application/json")
        n = int(self.headers.get("Content-Length") or 0)
        ctype = self.headers.get("Content-Type", "")
        if not 0 < n <= MAX_BYTES or not re.fullmatch(r"image/(png|jpeg|webp|gif)", ctype):
            return self.send(400, err("Send a PNG, JPG, WebP or GIF of at most 20 MB."), "application/json")
        mode = "test" if urllib.parse.parse_qs(url.query).get("mode") == ["test"] else "production"
        status, body, out_type, *cached = vectorize(self.rfile.read(n), ctype, mode)
        self.send(status, body, out_type, {"X-Cache": "hit"} if cached else {})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Vector Evaluator on http://localhost:{port}/  (Ctrl+C stops it)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass

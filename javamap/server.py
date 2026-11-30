"""JavaMap local server.

A stdlib-only HTTP server that scans Java source trees on the local disk and
serves the resulting model to the single-page UI in ./static.

Strictly local: it binds to 127.0.0.1, only reads folders you point it at,
and never makes network requests. The UI loads nothing from the internet.
"""

import hashlib
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from .model import build_model, find_java_files, fingerprint

VERSION = "1.0.0"
STATIC_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
DATA_DIR = os.path.expanduser(os.environ.get("JAVAMAP_HOME", "~/.javamap"))
RECENT_FILE = os.path.join(DATA_DIR, "recent.json")
MAX_SOURCE = 2 * 1024 * 1024


class ApiError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


_lock = threading.Lock()
_projects = {}   # id -> {id, path, name, opened}
_models = {}     # id -> (fingerprint, model json bytes, stats)


def _load_recent():
    try:
        with open(RECENT_FILE) as f:
            for p in json.load(f):
                _projects[p["id"]] = p
    except (OSError, ValueError, KeyError, TypeError):
        pass


def _save_recent():
    try:
        os.makedirs(DATA_DIR, exist_ok=True)
        items = sorted(_projects.values(), key=lambda r: -r.get("opened", 0))[:30]
        tmp = RECENT_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(items, f, indent=1)
        os.replace(tmp, RECENT_FILE)
    except OSError:
        pass


def _project_id(path):
    return hashlib.sha1(path.encode("utf-8")).hexdigest()[:10]


def open_project(source):
    if not source or not isinstance(source, str):
        raise ApiError("Enter the path of a folder containing Java sources")
    path = os.path.realpath(os.path.expanduser(source.strip()))
    if not os.path.isdir(path):
        raise ApiError("Not a folder: %s" % source)
    pid = _project_id(path)
    info = {"id": pid, "path": path, "name": os.path.basename(path) or path, "opened": time.time()}
    with _lock:
        _projects[pid] = info
        _save_recent()
    return info


def get_project(pid):
    p = _projects.get(pid or "")
    if not p:
        raise ApiError("Unknown project; open it again from the home screen", 404)
    if not os.path.isdir(p["path"]):
        raise ApiError("Folder no longer exists: %s" % p["path"], 404)
    return p


def model_bytes(p, force=False):
    files = find_java_files(p["path"])
    fp = fingerprint(files)
    hit = _models.get(p["id"])
    if hit and hit[0] == fp and not force:
        return hit[1]
    if not files:
        raise ApiError("No .java files found under %s" % p["path"], 404)
    m = build_model(p["path"], files)
    m["id"] = p["id"]
    data = json.dumps(m, separators=(",", ":")).encode("utf-8")
    _models[p["id"]] = (fp, data, m["stats"])
    return data


# ---------------------------------------------------------------- API

def api_model(q):
    p = get_project(q.get("project"))
    return ("json", model_bytes(p, force=q.get("refresh") == "1"))


def api_state(q):
    p = get_project(q.get("project"))
    return {"state": fingerprint(find_java_files(p["path"]))}


def api_source(q):
    p = get_project(q.get("project"))
    rel = q.get("file") or ""
    full = os.path.realpath(os.path.join(p["path"], rel))
    if not full.startswith(p["path"].rstrip(os.sep) + os.sep) or not full.endswith(".java"):
        raise ApiError("File is outside the project", 403)
    if not os.path.isfile(full):
        raise ApiError("No such file", 404)
    if os.path.getsize(full) > MAX_SOURCE:
        raise ApiError("File too large to show", 413)
    with open(full, "rb") as f:
        text = f.read().decode("utf-8", errors="replace")
    return {"file": rel, "text": text}


def api_open(body):
    return open_project(body.get("source"))


def api_recent(_q):
    items = sorted(_projects.values(), key=lambda r: -r.get("opened", 0))
    return {"projects": [dict(r, exists=os.path.isdir(r["path"])) for r in items]}


def api_forget(body):
    with _lock:
        _projects.pop(body.get("project"), None)
        _models.pop(body.get("project"), None)
        _save_recent()
    return {"ok": True}


def api_suggest(q):
    """Directory autocomplete for the path box (local filesystem only)."""
    raw = q.get("prefix") or ""
    prefix = os.path.expanduser(raw) if raw else os.path.expanduser("~/")
    base, partial = os.path.split(prefix)
    base = base or "/"
    out = []
    try:
        names = sorted(os.listdir(base), key=str.lower)
    except OSError:
        return {"items": []}
    home = os.path.expanduser("~")
    for n in names:
        if n.startswith(".") and not partial.startswith("."):
            continue
        if not n.lower().startswith(partial.lower()):
            continue
        full = os.path.join(base, n)
        if not os.path.isdir(full):
            continue
        is_java = any(os.path.exists(os.path.join(full, x)) for x in
                      ("pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "src/main/java"))
        shown = full
        if raw.startswith("~") and full.startswith(home):
            shown = "~" + full[len(home):]
        out.append({"path": shown, "java": is_java})
        if len(out) >= 60:
            break
    out.sort(key=lambda i: (not i["java"],))
    return {"items": out}


def api_config(_q):
    return {"version": VERSION}


GET_ROUTES = {
    "/api/model": api_model, "/api/state": api_state, "/api/source": api_source,
    "/api/recent": api_recent, "/api/suggest": api_suggest, "/api/config": api_config,
}
POST_ROUTES = {"/api/open": api_open, "/api/forget": api_forget}
STATIC_TYPES = {".html": "text/html; charset=utf-8", ".js": "application/javascript; charset=utf-8",
                ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon"}


class Handler(BaseHTTPRequestHandler):
    server_version = "JavaMap/" + VERSION
    allowed_hosts = set()

    def log_message(self, fmt, *args):
        if os.environ.get("JAVAMAP_DEBUG"):
            sys.stderr.write("%s\n" % (fmt % args))

    # DNS-rebinding defence: a random website can't reach us through a
    # hostname that resolves to 127.0.0.1.
    def _host_ok(self):
        return (self.headers.get("Host") or "") in self.allowed_hosts

    def _send(self, status, body, ctype="application/json; charset=utf-8"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; "
                         "connect-src 'self'; script-src 'self'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if not self._host_ok():
            return self._send(403, {"error": "Forbidden host"})
        url = urlparse(self.path)
        q = {k: v[-1] for k, v in parse_qs(url.query).items()}
        try:
            if url.path in GET_ROUTES:
                res = GET_ROUTES[url.path](q)
                if isinstance(res, tuple) and res[0] == "json":
                    return self._send(200, res[1])
                return self._send(200, res)
            if url.path.startswith("/api/"):
                return self._send(404, {"error": "No such endpoint"})
            return self._static(url.path)
        except ApiError as e:
            return self._send(e.status, {"error": str(e)})
        except Exception as e:  # noqa
            return self._send(500, {"error": "Internal error: %s" % e})

    def do_POST(self):
        if not self._host_ok():
            return self._send(403, {"error": "Forbidden host"})
        # Requiring a JSON content type forces a CORS preflight for cross-site requests.
        if not (self.headers.get("Content-Type") or "").startswith("application/json"):
            return self._send(415, {"error": "JSON required"})
        url = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length) or b"{}")
            if url.path not in POST_ROUTES:
                return self._send(404, {"error": "No such endpoint"})
            return self._send(200, POST_ROUTES[url.path](body))
        except ApiError as e:
            return self._send(e.status, {"error": str(e)})
        except Exception as e:  # noqa
            return self._send(500, {"error": "Internal error: %s" % e})

    def _static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        full = os.path.realpath(os.path.join(STATIC_DIR, path.lstrip("/")))
        if not full.startswith(os.path.realpath(STATIC_DIR) + os.sep) or not os.path.isfile(full):
            full = os.path.join(STATIC_DIR, "index.html")
        with open(full, "rb") as f:
            data = f.read()
        self._send(200, data, STATIC_TYPES.get(os.path.splitext(full)[1], "application/octet-stream"))


def serve(host="127.0.0.1", port=7788, initial=None, open_browser=True):
    _load_recent()
    httpd = None
    for p in range(port, port + 20):
        try:
            httpd = ThreadingHTTPServer((host, p), Handler)
            port = p
            break
        except OSError:
            continue
    if httpd is None:
        sys.exit("Could not find a free port starting at %d" % port)
    Handler.allowed_hosts = {"%s:%d" % (h, port) for h in ("127.0.0.1", "localhost", host)}
    url = "http://127.0.0.1:%d/" % port
    if initial:
        try:
            info = open_project(initial)
            url += "#/p/%s/graph" % info["id"]
        except ApiError as e:
            print("Could not open %s: %s" % (initial, e))
    print("JavaMap running at %s  (Ctrl+C to stop)" % url, flush=True)
    if open_browser:
        import webbrowser
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")


def export_html(root, out_path, with_source=True):
    """Write a single self-contained HTML file with the model (and sources) embedded."""
    root = os.path.realpath(os.path.expanduser(root))
    files = find_java_files(root)
    if not files:
        sys.exit("No .java files found under %s" % root)
    m = build_model(root, files)
    m["id"] = "static"
    m["root"] = os.path.basename(root)
    if with_source:
        src = {}
        for full, _, _ in files:
            rel = os.path.relpath(full, root)
            with open(full, "rb") as f:
                src[rel] = f.read().decode("utf-8", errors="replace")
        m["sources"] = src
    else:
        for method in m["methods"]:
            method.pop("values", None)
            method.pop("constructorFields", None)
        for call in m["calls"]:
            call.pop("args", None)

    def read(name):
        with open(os.path.join(STATIC_DIR, name), encoding="utf-8") as f:
            return f.read()

    html = read("index.html")
    data = json.dumps(m, separators=(",", ":")).replace("</", "<\\/")
    html = html.replace('<link rel="stylesheet" href="style.css">', "<style>\n" + read("style.css") + "\n</style>")
    html = html.replace('<link rel="icon" href="favicon.svg" type="image/svg+xml">', "")
    html = html.replace('<script src="app.js"></script>',
                        "<script>window.JAVAMAP_STATIC=" + data + ";</script>\n<script>\n"
                        + read("app.js").replace("</script", "<\\/script") + "\n</script>")
    with open(out_path, "w", encoding="utf-8") as f:
        f.write(html)
    print("Wrote %s (%d classes, %d methods, %d calls)" % (
        out_path, m["stats"]["classes"], m["stats"]["methods"], m["stats"]["calls"]))

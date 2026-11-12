import argparse
import json
import os

from .model import build_model
from .server import export_html, serve


def main():
    ap = argparse.ArgumentParser(prog="javamap",
                                 description="Local Java class / call-flow visualizer")
    ap.add_argument("project", nargs="?", help="folder with Java sources to open on start")
    ap.add_argument("-p", "--port", type=int, default=int(os.environ.get("JAVAMAP_PORT", 7788)))
    ap.add_argument("--no-browser", action="store_true", help="don't open a browser tab")
    ap.add_argument("--export", metavar="FILE.html",
                    help="write a single self-contained HTML report instead of starting the server")
    ap.add_argument("--no-source", action="store_true", help="with --export: don't embed source files")
    ap.add_argument("--json", metavar="FILE.json", help="write the raw model as JSON and exit")
    a = ap.parse_args()
    if a.export or a.json:
        if not a.project:
            ap.error("a project folder is required with --export / --json")
        if a.json:
            m = build_model(os.path.expanduser(a.project))
            with open(a.json, "w") as f:
                json.dump(m, f, indent=1)
            print("Wrote %s" % a.json)
        if a.export:
            export_html(a.project, a.export, with_source=not a.no_source)
        return
    serve(port=a.port, initial=a.project, open_browser=not a.no_browser)


if __name__ == "__main__":
    main()

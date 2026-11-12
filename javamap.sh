#!/bin/sh
# Launch JavaMap:  ./javamap.sh [project-path] [--port N] [--no-browser] [--export out.html]
HERE="$(cd "$(dirname "$0")" && pwd)"
PYTHONPATH="$HERE${PYTHONPATH:+:$PYTHONPATH}" exec python3 -m javamap "$@"

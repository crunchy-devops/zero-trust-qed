"""Root entry point for running the ztproof Python Flask Lake manager.

Usage:
    pip install -e '.[dev,web]'
    python3 flask_app.py
    # or:
    flask --app flask_app run --host 0.0.0.0 --port 5000
"""

from __future__ import annotations

import sys
from pathlib import Path

_SRC = str(Path(__file__).resolve().parent / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from ztproof.web import app, create_app, main

__all__ = ["app", "create_app", "main"]

if __name__ == "__main__":
    raise SystemExit(main())

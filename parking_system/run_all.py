"""
run_all.py — launch the SmartPark FastAPI backend (and optional dev/legacy frontends)
from the parking_system/ directory.

Usage:
    cd parking_system
    python run_all.py           # Backend only (serves built web/dist at http://127.0.0.1:8000)
    python run_all.py --dev     # Backend + Vite dev server (http://127.0.0.1:5173)
    python run_all.py --legacy  # Backend + legacy Streamlit UI (http://127.0.0.1:8501)
    python run_all.py --lan     # Opt-in 0.0.0.0 bind (change default admin credentials first!)
"""
from __future__ import annotations

import argparse
import os
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path


def _stop_process(proc: subprocess.Popen, name: str) -> None:
    """Terminate a child process (and its tree on Windows) without leaving orphans."""
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
    except OSError:
        return
    try:
        proc.wait(timeout=5)
        return
    except subprocess.TimeoutExpired:
        pass

    if os.name == "nt":
        subprocess.run(
            ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
    else:
        proc.kill()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        print(f"Warning: {name} (PID {proc.pid}) did not exit cleanly.", file=sys.stderr)


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Start SmartPark backend and optional dev/legacy UI.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dev", action="store_true", help="Also start the Vite dev server (port 5173).")
    mode.add_argument("--legacy", action="store_true", help="Also start the legacy Streamlit UI (port 8501).")
    parser.add_argument(
        "--lan",
        action="store_true",
        help="Bind uvicorn to 0.0.0.0 instead of 127.0.0.1 (LAN access).",
    )
    return parser.parse_args()


def main() -> None:
    args = _parse_args()
    root = Path(__file__).parent
    web_dir = root / "web"
    dist_index = web_dir / "dist" / "index.html"

    host = "0.0.0.0" if args.lan else "127.0.0.1"
    display_host = "localhost" if not args.lan else "0.0.0.0"

    if args.lan:
        print("=" * 60)
        print("WARNING: --lan enabled (binding to 0.0.0.0).")
        print("Change the default ADMIN_USERNAME and ADMIN_PASSWORD in .env")
        print("before exposing this server on your local network.")
        print("=" * 60)

    if not args.dev and not args.legacy and not dist_index.is_file():
        print("Web frontend bundle not found (web/dist is missing).")
        print("Build it with (PowerShell from parking_system/):")
        print("    Set-Location web; npm install; npm run build")
        print()

    def _handle_stop_signal(signum, frame):  # type: ignore[no-untyped-def]
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _handle_stop_signal)
    if hasattr(signal, "SIGBREAK"):
        signal.signal(signal.SIGBREAK, _handle_stop_signal)

    procs: list[tuple[str, subprocess.Popen]] = []

    backend = subprocess.Popen(
        [
            sys.executable, "-m", "uvicorn",
            "backend.main:app",
            "--host", host,
            "--port", "8000",
        ],
        cwd=root,
        stdin=subprocess.DEVNULL,
    )
    procs.append(("backend", backend))

    if args.dev:
        npm_bin = shutil.which("npm")
        if not npm_bin:
            _stop_process(backend, "backend")
            print("Error: 'npm' executable not found on PATH.", file=sys.stderr)
            sys.exit(1)
        vite = subprocess.Popen(
            [npm_bin, "run", "dev"],
            cwd=web_dir,
            stdin=subprocess.DEVNULL,
        )
        procs.append(("vite", vite))
    elif args.legacy:
        streamlit = subprocess.Popen(
            [
                sys.executable, "-m", "streamlit",
                "run", str(root / "legacy_streamlit" / "app.py"),
                "--server.port", "8501",
                "--server.address", host,
                "--server.headless", "true",
                "--browser.gatherUsageStats", "false",
            ],
            cwd=root,
            stdin=subprocess.DEVNULL,
        )
        procs.append(("streamlit", streamlit))

    print("=" * 56)
    print(f"Backend  -> http://{display_host}:8000")
    if args.dev:
        print("Web Dev  -> http://127.0.0.1:5173 (proxied to :8000)")
    elif args.legacy:
        print(f"Legacy   -> http://{display_host}:8501")
    elif dist_index.is_file():
        print(f"Web UI   -> http://{display_host}:8000/")
    print(f"API docs -> http://{display_host}:8000/docs")
    print("Press Ctrl+C to stop.")
    print("=" * 56)

    try:
        while True:
            for name, proc in procs:
                rc = proc.poll()
                if rc is not None:
                    print(f"{name} exited with code {rc}; shutting down...")
                    return
            time.sleep(0.4)
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        for name, proc in reversed(procs):
            _stop_process(proc, name)


if __name__ == "__main__":
    main()

"""Launch isolated backend server against a temporary SQLite DB and QR dir for Playwright e2e."""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db-path", required=True)
    parser.add_argument("--qr-dir", required=True)
    parser.add_argument("--port", type=int, required=True)
    args = parser.parse_args()

    db_path = Path(args.db_path).resolve()
    qr_dir = Path(args.qr_dir).resolve()
    qr_dir.mkdir(parents=True, exist_ok=True)

    # Set environment BEFORE importing backend.*
    os.environ["DATABASE_URL"] = f"sqlite:///{db_path.as_posix()}"
    os.environ["VIDEO_SOURCE"] = os.environ.get("VIDEO_SOURCE", "synthetic")
    os.environ["VISION_INTERVAL"] = os.environ.get("VISION_INTERVAL", "1")
    os.environ["JWT_SECRET"] = os.environ.get("JWT_SECRET", "e2e_jwt_secret_key_32_chars_long")
    os.environ["QR_SECRET"] = os.environ.get("QR_SECRET", "e2e_qr_secret_key_32_chars_long_x")
    os.environ["ADMIN_USERNAME"] = os.environ.get("ADMIN_USERNAME", "admin")
    os.environ["ADMIN_PASSWORD"] = os.environ.get("ADMIN_PASSWORD", "AdminPass123")
    os.environ["DETECTION_THRESHOLD"] = os.environ.get("DETECTION_THRESHOLD", "500")
    os.environ["SEARCH_RATE_LIMIT_PER_MIN"] = os.environ.get("SEARCH_RATE_LIMIT_PER_MIN", "600")

    import backend.services.qr_service as qr_service
    qr_service.QR_DIR = qr_dir

    from seed import seed_database
    seed_database(reset=True)

    import uvicorn
    uvicorn.run(
        "backend.main:app",
        host="127.0.0.1",
        port=args.port,
        log_level="warning",
        access_log=False,
    )


if __name__ == "__main__":
    main()

"""
slot_mapper.py — interactive ROI-drawing tool (spec §8).

Draw rectangles over a video frame to define slot detection regions, then
save them to vision/slots.json.

Usage::
    python vision/slot_mapper.py --source 0          # webcam index
    python vision/slot_mapper.py --source video.mp4  # video file

Controls inside the window:
    Draw  : left-click and drag
    s     : save slots.json and exit
    r     : reset all drawn rectangles
    q     : quit without saving

Note: This tool is NOT tested headlessly.  For the synthetic source,
vision/slots.json is auto-generated at app startup.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

try:
    import cv2
except ImportError:
    sys.exit("opencv-python is required: pip install opencv-python")

_SLOTS_PATH = Path(__file__).parent / "slots.json"

# Module-level mutable state used by the mouse callback
_drawing = False
_start_pt: tuple[int, int] | None = None
_live_rect: tuple[int, int, int, int] | None = None
_saved_rects: list[tuple[int, int, int, int]] = []


def _mouse_cb(event: int, x: int, y: int, flags: int, param: object) -> None:
    global _drawing, _start_pt, _live_rect
    if event == cv2.EVENT_LBUTTONDOWN:
        _drawing = True
        _start_pt = (x, y)
        _live_rect = None
    elif event == cv2.EVENT_MOUSEMOVE and _drawing and _start_pt:
        rx = min(_start_pt[0], x)
        ry = min(_start_pt[1], y)
        _live_rect = (rx, ry, abs(x - _start_pt[0]), abs(y - _start_pt[1]))
    elif event == cv2.EVENT_LBUTTONUP:
        _drawing = False
        if _live_rect and _live_rect[2] > 5 and _live_rect[3] > 5:
            _saved_rects.append(_live_rect)
            print(f"  Slot {len(_saved_rects):02d}: {_live_rect}")
        _live_rect = None


def main() -> None:
    parser = argparse.ArgumentParser(description="Parking slot ROI mapper")
    parser.add_argument("--source", default="0", help="Webcam index or video file path")
    parser.add_argument("--zone", default="A", help="Zone label prefix (A, B, …)")
    args = parser.parse_args()

    src: int | str = int(args.source) if args.source.isdigit() else args.source
    cap = cv2.VideoCapture(src)
    if not cap.isOpened():
        sys.exit(f"Cannot open source: {src}")

    ok, base_frame = cap.read()
    cap.release()
    if not ok:
        sys.exit("Could not read a frame from the source.")

    cv2.namedWindow("Slot Mapper — press s=save r=reset q=quit", cv2.WINDOW_NORMAL)
    cv2.setMouseCallback("Slot Mapper — press s=save r=reset q=quit", _mouse_cb)
    print(f"Draw rectangles over each parking slot.  Zone prefix: {args.zone}")

    while True:
        display = base_frame.copy()
        for i, (rx, ry, rw, rh) in enumerate(_saved_rects):
            cv2.rectangle(display, (rx, ry), (rx + rw, ry + rh), (0, 200, 0), 2)
            cv2.putText(
                display, f"{args.zone}{i + 1}",
                (rx + 4, ry + 18), cv2.FONT_HERSHEY_SIMPLEX,
                0.5, (0, 255, 0), 1,
            )
        if _live_rect:
            rx, ry, rw, rh = _live_rect
            cv2.rectangle(display, (rx, ry), (rx + rw, ry + rh), (0, 200, 255), 1)

        cv2.imshow("Slot Mapper — press s=save r=reset q=quit", display)
        key = cv2.waitKey(30) & 0xFF

        if key == ord("s"):
            slots = [
                {"label": f"{args.zone}{i + 1}", "zone": args.zone, "roi": list(r)}
                for i, r in enumerate(_saved_rects)
            ]
            _SLOTS_PATH.write_text(json.dumps({"slots": slots}, indent=2))
            print(f"Saved {len(slots)} slots → {_SLOTS_PATH}")
            break
        elif key == ord("r"):
            _saved_rects.clear()
            print("Slots cleared.")
        elif key == ord("q"):
            break

    cv2.destroyAllWindows()


if __name__ == "__main__":
    main()

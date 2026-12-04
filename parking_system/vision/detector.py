"""
Slot occupancy detector (spec §8).

Detection pipeline per slot ROI:
    grayscale -> Gaussian blur -> adaptive threshold (BINARY_INV)
    -> median blur -> dilate -> count non-zero pixels -> compare to threshold.

With blockSize=25 and C=10 (THRESH_BINARY_INV), smooth asphalt noise produces
0 non-zero pixels while vehicle edges, outlines, and windshield transitions
produce > 1000 non-zero pixels across all car colours, comfortably above
the default threshold (500).
"""
from __future__ import annotations

import cv2
import numpy as np

_DILATE_KERNEL = np.ones((3, 3), np.uint8)


def detect_slots(
    frame: np.ndarray,
    slot_configs: list[dict],
    threshold: int = 500,
) -> tuple[dict[str, bool], np.ndarray]:
    """
    Detect occupancy for every slot ROI and return an annotated frame.

    Parameters
    ----------
    frame : np.ndarray
        BGR uint8 image.
    slot_configs : list[dict]
        Each dict: ``{"label": str, "zone": str, "roi": [x, y, w, h]}``
        (with optional per-slot ``"threshold": int``).
    threshold : int
        Global default non-zero pixel count >= this value -> occupied;
        vacant if count < threshold.

    Returns
    -------
    detections : dict[str, bool]
        ``{label: True}`` if the slot is detected as occupied.
    annotated : np.ndarray
        Copy of *frame* with coloured bounding boxes and a summary banner.
    """
    annotated = frame.copy()
    detections: dict[str, bool] = {}
    free_count = 0
    total_count = len(slot_configs)

    for slot in slot_configs:
        label: str = slot["label"]
        x, y, w, h = slot["roi"]

        # Clamp ROI to actual frame size
        x = max(0, int(x))
        y = max(0, int(y))
        x2 = min(frame.shape[1], x + int(w))
        y2 = min(frame.shape[0], y + int(h))

        if x2 <= x or y2 <= y:
            detections[label] = False
            free_count += 1
            continue

        roi = frame[y:y2, x:x2]

        # ---- Detection pipeline (spec §8) --------------------------------
        gray = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
        blurred = cv2.GaussianBlur(gray, (3, 3), 1)
        thresh = cv2.adaptiveThreshold(
            blurred,
            255,
            cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
            cv2.THRESH_BINARY_INV,
            blockSize=25,
            C=10,
        )
        median = cv2.medianBlur(thresh, 5)
        dilated = cv2.dilate(median, _DILATE_KERNEL, iterations=1)

        count = cv2.countNonZero(dilated)
        slot_threshold = int(slot.get("threshold", threshold))
        occupied = count >= slot_threshold
        # ------------------------------------------------------------------

        detections[label] = occupied
        if not occupied:
            free_count += 1

        # Annotate: green rectangle = vacant, red = occupied
        color_bgr = (68, 68, 239) if occupied else (94, 197, 34)
        cv2.rectangle(annotated, (x, y), (x2, y2), color_bgr, 2)
        cv2.putText(
            annotated,
            label,
            (x + 4, y + 18),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.48,
            color_bgr,
            1,
            cv2.LINE_AA,
        )

    # Banner: "Free X / Total Y"
    banner = f"Free {free_count} / Total {total_count}"
    cv2.rectangle(annotated, (0, 0), (annotated.shape[1], 30), (18, 18, 18), -1)
    cv2.putText(
        annotated,
        banner,
        (10, 22),
        cv2.FONT_HERSHEY_SIMPLEX,
        0.72,
        (238, 211, 34),
        2,
        cv2.LINE_AA,
    )

    return detections, annotated

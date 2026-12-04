"""
Synthetic top-down parking lot video source (spec §8).

Generates a deterministic 640×480 BGR frame showing 12 slots (A1-A6, B1-B6)
in two rows.  "Cars" are drawn as coloured rectangles with windshield detail
and body texture, providing enough edge density for the adaptive-threshold
detector to distinguish occupied from vacant slots reliably (≥ 95 % accuracy).

Usage::
    lot = SyntheticLot(seed=42)
    frame, ground_truth = lot.get_frame()
    # ground_truth: {"A1": True, "A2": False, ...}  True = occupied
"""
from __future__ import annotations

import numpy as np
import cv2

# ---------------------------------------------------------------------------
# Layout constants (all in pixels)
# ---------------------------------------------------------------------------
_FRAME_W: int = 640
_FRAME_H: int = 480

_SLOT_W: int = 90          # width of one parking slot
_SLOT_H: int = 165         # height of one parking slot
_SLOT_GAP: int = 10        # horizontal gap between slots
_LEFT_MARGIN: int = 25     # space to the left of the first slot
_ROW_Y: list[int] = [50, 265]   # top-y of each row

_ROW_LABELS: list[list[str]] = [
    ["A1", "A2", "A3", "A4", "A5", "A6"],
    ["B1", "B2", "B3", "B4", "B5", "B6"],
]

# Detection ROI is inset from the slot boundary to avoid painted lines
_SLOT_INSET: int = 8
# Car body is drawn with a larger inset so edge contrast is clearly inside the ROI
_CAR_INSET: int = 10

# Timer range: frames between state toggles (kept long so toggling is sparse)
_TIMER_LO: int = 45
_TIMER_HI: int = 130


class SyntheticLot:
    """
    Deterministic synthetic parking-lot generator.

    Parameters
    ----------
    seed : int
        Random seed for full reproducibility.
    """

    def __init__(self, seed: int = 42) -> None:
        self._rng = np.random.default_rng(seed)
        self._frame_no: int = 0

        # Flat list of all slot labels (order matters for determinism)
        self._labels: list[str] = [lbl for row in _ROW_LABELS for lbl in row]

        # Pre-compute slot bounding boxes: label → (x, y, w, h)
        self._bboxes: dict[str, tuple[int, int, int, int]] = {}
        for row_idx, (y, labels) in enumerate(zip(_ROW_Y, _ROW_LABELS)):
            for col_idx, label in enumerate(labels):
                x = _LEFT_MARGIN + col_idx * (_SLOT_W + _SLOT_GAP)
                self._bboxes[label] = (x, y, _SLOT_W, _SLOT_H)

        # Per-slot mutable state
        self._occupied: dict[str, bool] = {
            lbl: bool(self._rng.integers(0, 2)) for lbl in self._labels
        }
        self._timers: dict[str, int] = {
            lbl: int(self._rng.integers(_TIMER_LO, _TIMER_HI))
            for lbl in self._labels
        }
        self._car_colors: dict[str, tuple[int, int, int]] = {
            lbl: self._new_car_color() for lbl in self._labels
        }

    # ------------------------------------------------------------------
    # Public API
    # ------------------------------------------------------------------

    def get_frame(self) -> tuple[np.ndarray, dict[str, bool]]:
        """
        Advance the simulation by one tick and return a rendered frame.

        Returns
        -------
        frame : np.ndarray
            BGR uint8 array of shape (480, 640, 3).
        ground_truth : dict[str, bool]
            ``{label: True}`` if the slot is occupied in this frame.
        """
        self._tick()
        frame = self._render()
        self._frame_no += 1
        return frame, dict(self._occupied)

    def get_slots_config(self) -> list[dict]:
        """
        Return slot config dicts for :func:`vision.detector.detect_slots`.

        Each dict has the keys ``label``, ``zone``, and ``roi`` (``[x, y, w, h]``).
        The ROI is inset by ``_SLOT_INSET`` pixels so the painted boundary lines
        do not distort the pixel-count measurement.
        """
        result: list[dict] = []
        for y, labels in zip(_ROW_Y, _ROW_LABELS):
            for col_idx, label in enumerate(labels):
                x = _LEFT_MARGIN + col_idx * (_SLOT_W + _SLOT_GAP)
                result.append(
                    {
                        "label": label,
                        "zone": label[0],
                        "roi": [
                            x + _SLOT_INSET,
                            y + _SLOT_INSET,
                            _SLOT_W - 2 * _SLOT_INSET,
                            _SLOT_H - 2 * _SLOT_INSET,
                        ],
                    }
                )
        return result

    # ------------------------------------------------------------------
    # Private helpers
    # ------------------------------------------------------------------

    def _new_car_color(self) -> tuple[int, int, int]:
        """Random BGR colour, distinctly brighter than the asphalt (~52 grey)."""
        base = int(self._rng.integers(110, 210))
        r = int(np.clip(base + self._rng.integers(-35, 35), 80, 255))
        g = int(np.clip(base + self._rng.integers(-35, 35), 80, 255))
        b = int(np.clip(base + self._rng.integers(-35, 35), 80, 255))
        return (b, g, r)  # OpenCV uses BGR

    def _tick(self) -> None:
        """Decrement each slot timer; toggle occupancy and pick a new colour on expiry."""
        for lbl in self._labels:
            self._timers[lbl] -= 1
            if self._timers[lbl] <= 0:
                self._occupied[lbl] = not self._occupied[lbl]
                self._timers[lbl] = int(self._rng.integers(_TIMER_LO, _TIMER_HI))
                self._car_colors[lbl] = self._new_car_color()

    def _render(self) -> np.ndarray:
        """Compose a full frame."""
        # --- Asphalt background (dark grey with gentle per-pixel texture) ---
        frame = np.full((_FRAME_H, _FRAME_W, 3), 52, dtype=np.uint8)
        noise_2d = (self._rng.random((_FRAME_H, _FRAME_W)) * 12 - 6).astype(np.int16)
        for c in range(3):
            frame[:, :, c] = np.clip(
                frame[:, :, c].astype(np.int16) + noise_2d, 0, 255
            ).astype(np.uint8)

        # --- Driving lane between the two slot rows ---
        lane_top = _ROW_Y[0] + _SLOT_H + 2
        lane_bot = _ROW_Y[1] - 2
        cv2.rectangle(frame, (0, lane_top), (_FRAME_W, lane_bot), (42, 42, 42), -1)
        # Yellow dashed centre line
        for y in range(lane_top + 8, lane_bot - 8, 22):
            cv2.line(frame, (0, y), (_FRAME_W, y), (40, 160, 190), 1)

        # --- Slots ---
        for label, (sx, sy, sw, sh) in self._bboxes.items():
            self._draw_slot(frame, label, sx, sy, sw, sh)

        # --- Slot labels (below each slot) ---
        for y, labels in zip(_ROW_Y, _ROW_LABELS):
            for col_idx, label in enumerate(labels):
                tx = _LEFT_MARGIN + col_idx * (_SLOT_W + _SLOT_GAP) + _SLOT_W // 2 - 10
                ty = y + _SLOT_H + 14
                cv2.putText(
                    frame, label, (tx, ty),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.42, (190, 190, 190), 1, cv2.LINE_AA,
                )

        # --- Title bar ---
        cv2.rectangle(frame, (0, 0), (_FRAME_W, 28), (18, 18, 18), -1)
        cv2.putText(
            frame, "Smart Parking - Synthetic Feed",
            (8, 20), cv2.FONT_HERSHEY_SIMPLEX, 0.56,
            (80, 220, 220), 1, cv2.LINE_AA,
        )
        return frame

    def _draw_slot(
        self,
        frame: np.ndarray,
        label: str,
        sx: int, sy: int, sw: int, sh: int,
    ) -> None:
        """Draw one slot rectangle and, if occupied, the car inside it."""
        # Slot floor (slightly lighter than the lane asphalt)
        cv2.rectangle(frame, (sx, sy), (sx + sw, sy + sh), (58, 58, 58), -1)
        # White painted boundary lines
        cv2.rectangle(frame, (sx, sy), (sx + sw, sy + sh), (210, 210, 210), 2)

        if not self._occupied[label]:
            return  # vacant — nothing more to draw

        color = self._car_colors[label]
        cx = sx + _CAR_INSET
        cy = sy + _CAR_INSET
        cw = sw - 2 * _CAR_INSET   # 70 px
        ch = sh - 2 * _CAR_INSET   # 145 px

        # --- Car body ---
        cv2.rectangle(frame, (cx, cy), (cx + cw, cy + ch), color, -1)

        # Body texture noise (adds internal detail for edge-density detector)
        body = frame[cy: cy + ch, cx: cx + cw].astype(np.int16)
        t_noise = (self._rng.random((ch, cw, 1)) * 22 - 11).astype(np.int16)
        frame[cy: cy + ch, cx: cx + cw] = np.clip(body + t_noise, 0, 255).astype(np.uint8)

        # --- Windshield (front, top ~28 % of body height) ---
        ws_h = max(1, int(ch * 0.28))
        ws_x1 = cx + cw // 6
        ws_x2 = cx + cw - cw // 6
        ws_y1 = cy + 8
        ws_y2 = ws_y1 + ws_h
        ws_color: tuple[int, int, int] = tuple(min(255, c + 70) for c in color)  # type: ignore[assignment]
        cv2.rectangle(frame, (ws_x1, ws_y1), (ws_x2, ws_y2), ws_color, -1)
        # Windshield divider
        mid_x = (ws_x1 + ws_x2) // 2
        div_color: tuple[int, int, int] = tuple(max(0, c - 30) for c in ws_color)  # type: ignore[assignment]
        cv2.line(frame, (mid_x, ws_y1), (mid_x, ws_y2), div_color, 1)

        # --- Rear window (bottom ~18 % of body height) ---
        rw_h = max(1, int(ch * 0.18))
        rw_y1 = cy + ch - rw_h - 6
        rw_y2 = rw_y1 + rw_h
        cv2.rectangle(frame, (ws_x1, rw_y1), (ws_x2, rw_y2), ws_color, -1)

        # --- Dark outline around car body ---
        outline: tuple[int, int, int] = tuple(max(0, c - 50) for c in color)  # type: ignore[assignment]
        cv2.rectangle(frame, (cx, cy), (cx + cw, cy + ch), outline, 1)

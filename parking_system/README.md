# Smart Parking Management System (Python & Computer Vision)

A local, single-machine **Real-Time Vehicle Parking Management System** built across five integrated layers—combining OpenCV slot occupancy detection, reservation management, cryptographically signed QR gate access, configurable `Decimal` fee calculation with PDF receipts, and a 30-day admin analytics dashboard.

Everything runs locally with zero paid APIs, cloud services, Docker containers, or external ML model downloads.

---

## System Layers

| Layer | Feature | Key Modules |
| :--- | :--- | :--- |
| **L1 — Live Slot Display** | Background OpenCV detector + synthetic/webcam/MP4 feed + 2 s polling grid | `vision/worker.py`, `vision/detector.py`, `vision/synthetic_lot.py`, `backend/services/slot_status.py`, `frontend/pages/1_Live_Slots.py` |
| **L2 — Auth & Booking** | PBKDF2-HMAC user auth, JWT login, overlap & 15-min CV checks, 3-booking cap, auto-expiry | `backend/auth.py`, `backend/services/booking.py`, `backend/routers/bookings.py`, `frontend/pages/2_Book_Slot.py` |
| **L3 — QR Entry Gate** | Separate `QR_SECRET`-signed entry QR PNGs, `cv2.QRCodeDetector` scan, `gate_logs` audit trail | `backend/services/qr_service.py`, `backend/routers/gate.py`, `frontend/qr_utils.py`, `frontend/pages/3_Gate_Scanner.py` |
| **L4 — Exit, Fee Engine & Receipts** | JSON-driven Rs fee engine (`Decimal` + `ROUND_CEILING`), mock UPI/Card checkout, `fpdf2` PDF receipt | `config/fee_rules.json`, `backend/services/fee_engine.py`, `backend/services/payment.py`, `backend/services/receipt.py`, `frontend/pages/4_Exit_and_Payment.py` |
| **L5 — Admin Analytics & Control** | 30-day synthetic history seeder, Plotly analytics charts, CSV export, slot maintenance toggles | `seed.py`, `backend/services/analytics.py`, `backend/routers/admin.py`, `frontend/pages/5_Admin_Dashboard.py` |

---

## Architecture (Two-Process Design)

The system strictly separates backend state/CV processing (**Process A**) from the presentation UI (**Process B**). Streamlit never imports SQLAlchemy or touches `parking.db` directly; every UI action goes over HTTP.

```mermaid
flowchart LR
    subgraph ProcessA["Process A: FastAPI Backend (uvicorn :8000)"]
        API["FastAPI App & Routers\n(auth, bookings, gate, payments, admin, /slots)"]
        Lifespan["App Lifespan Manager"]
        VisionThread["VisionWorker Thread\n(daemon, polls every VISION_INTERVAL s)"]
        Det["OpenCV Detector\n(adaptiveThreshold + morphology)"]
        JpegBuf[("In-Memory Annotated\nJPEG + Lock")]
        DB[("SQLite DB (parking.db)\nWAL Mode + UTCDateTime")]

        Lifespan -->|starts/stops| VisionThread
        VisionThread -->|reads frames| Det
        Det -->|annotated frame| JpegBuf
        VisionThread -->|updates cv_occupied & history| DB
        API <-->|SQLAlchemy ORM| DB
        API -->|reads /vision/frame.jpg| JpegBuf
    end

    subgraph ProcessB["Process B: Streamlit Frontend (:8501)"]
        Pages["Multipage UI\n(Live Slots, Book Slot, Gate Scanner,\nExit & Payment, Admin Dashboard)"]
        Client["frontend/api_client.py\n(requests.Session HTTP)"]
        Pages --> Client
    end

    Client -->|"REST JSON + Bearer JWT\n+ GET /vision/frame.jpg (every 2s)"| API
```

---

## Tech Stack

- **Runtime:** Python 3.10+ (verified on Python 3.13 on Windows)
- **Backend API & Auth:** FastAPI, Uvicorn, Pydantic v2, SQLAlchemy 2.0 (SQLite WAL), PyJWT (`HS256`), `python-dotenv`, `hashlib.pbkdf2_hmac` (stdlib, 100,000 SHA-256 iterations)
- **Computer Vision & QR:** OpenCV (`opencv-python`), NumPy, `qrcode[pil]`
- **Frontend & Analytics:** Streamlit (`st.fragment(run_every=2)` for live feed, `st.camera_input` + upload fallback), Requests, Pandas, Plotly, FPDF2
- **Testing:** `pytest`, `httpx` (`72` automated tests across unit, CV, API, and end-to-end flows)
- **Explicit Exclusions:** No `streamlit-webrtc`, Celery, Redis, Docker, or pretrained deep-learning weight downloads.

---

## Windows Setup & Running

### 1. Create Environment & Install Dependencies
```powershell
cd parking_system
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 2. Configure `.env`
```powershell
copy .env.example .env
```
Key `.env` variables:
- `JWT_SECRET` / `QR_SECRET` — distinct HMAC signing secrets (change both before sharing or deploying)
- `ADMIN_USERNAME` / `ADMIN_PASSWORD` — default admin credentials seeded automatically on backend startup and `seed.py`
- `DISPLAY_TZ` — UI/report display timezone (default `Asia/Kolkata`; database always stores timezone-aware UTC)
- `VIDEO_SOURCE` — `synthetic` (default deterministic 12-slot simulator), `webcam` (`cv2.VideoCapture(0)`), or path to an `.mp4` video file
- `DETECTION_THRESHOLD` (`500`) & `VISION_INTERVAL` (`3` seconds)

### 3. Seed 30 Days of Realistic History
```powershell
python seed.py
```
This populates the 12 parking slots (`A1`–`A6`, `B1`–`B6`), the `.env` admin user, demo driver accounts, and 30 days of realistic weekday/peak-hour bookings, exits, payments (calculated via `fee_engine.calculate_fee`), `gate_logs`, and `occupancy_history`. Pass `--reset` (`python seed.py --reset`) to wipe and regenerate cleanly.

### 4. Start Both Processes Together
```powershell
python run_all.py
```
- **Frontend UI:** http://localhost:8501
- **Backend API:** http://localhost:8000
- **Interactive API Docs (Swagger):** http://localhost:8000/docs

Press **`Ctrl+C`** in the launcher terminal to terminate both Streamlit and Uvicorn cleanly (with Windows process-tree fallback so no background processes remain orphaned).

> **Default Admin Login:** Using the unmodified `.env.example`, log in on the **Admin Dashboard** (or Book Slot page) with username/email **`admin`** (stored as **`admin@parking.local`**) and password **`AdminPass123`**. Update `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` for non-demo use.
>
> **Demo Drivers & Marketplace Hosts:** `seed.py` populates 6 demo drivers (`aarav.demo@parking.local`, `priya.demo@parking.local`, `rohan.demo@parking.local`, `sneha.demo@parking.local`, `kavya.demo@parking.local`, `vikram.demo@parking.local`) and 8 spot owners (`owner1.demo@parking.local` through `owner8.demo@parking.local`). Every seeded demo driver and owner account uses password **`DemoPass123`**.

---

## Demo Walkthrough

1. **Monitor Live Availability (`1_Live_Slots`):** View the live annotated camera stream (`GET /vision/frame.jpg` refreshed every 2 s) side-by-side with the 12-slot status grid derived exclusively from `get_slot_status(slot, now)`.
2. **Register & Reserve (`2_Book_Slot`):** Register a driver account (e.g., `rohan.verma@parking.local`) or sign in. Review each slot's existing booked windows, choose a vacant slot and window, and receive a signed QR PNG.
3. **Enter at Gate (`3_Gate_Scanner`):** Switch to **Upload QR Image** (or **Camera Snapshot**), submit the booking QR PNG (`POST /gate/entry`), and observe **GATE OPEN — Entry Granted**. Scanning the same QR again shows **GATE CLOSED — Entry Denied** (`ALREADY_ENTERED`), with both events recorded in `gate_logs`.
4. **Exit, Pay & Receipt (`4_Exit_and_Payment`):** Scan the active QR on exit (`POST /gate/exit`) to inspect the itemized Rs fee breakdown (base + overstay), complete **Mock UPI** or **Mock Card** payment (automatically skipped if duration ≤ 15-min grace = Rs 0), and download the **PDF Receipt**.
5. **Admin Analytics & Maintenance (`5_Admin_Dashboard`):** Sign in with the admin account to review KPI cards, interactive Plotly trends (daily revenue, hourly arrival/occupancy curve, weekday demand, vehicle mix, zone revenue, 30-day occupancy timeline), toggle any slot into `MAINTENANCE`, filter tables, and download CSV exports.

---

## Screenshots

| Page | Preview |
| :--- | :--- |
| **Live Slots** — Annotated CV camera feed + unified 12-slot grid | ![Live Slots](docs/screenshots/01_live_slots.png) |
| **Book Slot with QR** — Confirmed reservation + signed entry QR PNG | ![Book Slot QR](docs/screenshots/02_book_slot_qr.png) |
| **Gate Scanner (Granted)** — Valid entry QR opens gate and logs `GRANTED` | ![Gate Granted](docs/screenshots/03_gate_scanner_granted.png) |
| **Gate Scanner (Denied)** — Re-scanned `ACTIVE` QR denied and logged | ![Gate Denied](docs/screenshots/04_gate_scanner_denied.png) |
| **Exit & Payment** — Itemized Rs fee breakdown + mock UPI/Card checkout | ![Exit Fee Payment](docs/screenshots/05_exit_fee_payment.png) |
| **Paid Receipt** — Completed checkout + `fpdf2` PDF receipt download | ![Exit Receipt](docs/screenshots/06_exit_receipt.png) |
| **Admin Dashboard (KPIs & Charts)** — 30-day revenue, peak hours, vehicle/zone mix | ![Admin KPIs and Charts](docs/screenshots/07_admin_dashboard_kpis_charts.png) |
| **Admin Maintenance Toggle & Records** — `B6` in `MAINTENANCE` + filterable CSV tables | ![Admin Maintenance](docs/screenshots/08_admin_maintenance_toggle.png) |

---

## Running Tests

```powershell
pytest -s -v
```
Runs all **72 automated tests** covering fee rules (including every §7.4 worked example), slot-status precedence, overlap/CV/3-booking/expiry booking rules, QR signing & gate denial reasons, end-to-end exit/payment/PDF flow, synthetic CV accuracy, and admin RBAC/analytics.

---

## Known Limitations

- **Snapshot-Only Camera QR Scanning:** Per architecture rules (`no streamlit-webrtc`), the Gate Scanner and Exit pages use `st.camera_input` (manual single-frame snapshot) plus PNG/JPG image upload rather than continuous live webcam video decoding in the browser.
- **Simulated Payment Gateway:** Payments use local `MOCK_UPI` and `MOCK_CARD` validation (`process_mock_payment`) with no real banking rails, webhooks, or UPI settlement.
- **Classical CV on Synthetic / Controlled Video:** By default `VIDEO_SOURCE=synthetic` runs a top-down 12-slot generator (`SyntheticLot`). Switching to real CCTV footage requires camera calibration (`vision/slot_mapper.py`) and is sensitive to shadows, heavy headlights, or oblique occlusion.
- **Single-Machine SQLite Concurrency:** SQLite WAL handles local reads/writes cleanly for a single-machine college demo, but lacks row-level locking (`SELECT ... FOR UPDATE`) for high-concurrency distributed deployments.

## Future Scope

- **Automatic License Plate Recognition (ALPR):** OCR extraction of plates at entry/exit barriers to cross-verify against booking records automatically.
- **Deep Learning Detector (YOLO / CNN):** Replace pixel-count thresholding with lightweight local ONNX/YOLO inference for oblique angles, night lighting, and vehicle-type classification (`CAR` vs `BIKE`).
- **Production Payment Gateway:** Integrate Razorpay/Stripe Checkout with signed webhook verification.
- **Hardware / IoT Integration:** Connect Raspberry Pi GPIO or MQTT controllers for physical boom barriers and ultrasonic slot LEDs.
- **Mobile Driver App & Navigation:** Native iOS/Android client with turn-by-turn indoor bay guidance and push expiration alerts.

---

## Additional Documentation

- [Project Report](docs/PROJECT_REPORT.md)
- [Viva Voce Q&A (25 Questions)](docs/VIVA_QA.md)
- [Presentation Outline (14 Slides)](docs/PPT_OUTLINE.md)
- [Authoritative Specification](SPEC.md)

# AMENDMENT A: Owner availability

## A1. What owners can do
Owners sell time on their spot in any combination of:
1. ALL THE TIME (24/7) until they pause it.
2. WEEKLY windows (for example Mon to Fri 09:00 to 18:00), including overnight windows (for example 20:00 to 08:00).
3. ONE-OFF dated windows (for example Sat 14 Dec 09:00 to Sun 15 Dec 18:00).
4. A validity period: available_from and an optional available_until ("until I pause it" when empty).
5. BLOCKS: times they need the spot back (subtract from everything above).
6. QUICK SELL: "free now for the next N hours / until HH:MM / for today" in one click.
7. Booking length limits per listing: min_booking_minutes (30 to 1440, default 30) and max_booking_minutes (min to 1440, default 1440).

## A2. Data model (extends SPEC_V3 section 3; migration stays idempotent)
listings: add availability_mode[ALWAYS|SCHEDULED], available_from_utc (default creation time), available_until_utc null, min_booking_minutes, max_booking_minutes.
availability_rules(id, listing_id, weekday 0-6, start_time, end_time): end_time may be "24:00" (end of day) or earlier than/equal-to-start only when it means "ends the next day" (overnight). start == end is rejected (use ALWAYS for 24 hours). Max 14 rules. Rules that overlap on the same weekday (after expanding overnight spill) are rejected with a clear message.
availability_windows(id, listing_id, start_utc, end_utc, note null max 100): end > start, at least 30 minutes, at most 31 days each, max 20 active windows. Past windows are hidden from the editor.
availability_blocks(id, listing_id, start_utc, end_utc, reason null max 100): end > start.
MANAGED_LOT listings are always ALWAYS.

## A3. ONE availability function (no duplicate logic anywhere)
availability_intervals(listing, range_start_utc, range_end_utc) returns the merged list of UTC intervals when the listing can be booked:
- ALWAYS: the range intersected with [available_from, available_until].
- SCHEDULED: the union of expanded weekly rules (expanded in the listing's timezone with zoneinfo, correct for overnight windows and DST) and dated windows, intersected with [available_from, available_until].
- Subtract blocks. Merge intervals that touch or overlap (so Mon 09:00-12:00 plus Mon 12:00-18:00 behaves as 09:00-18:00).
A requested window fits only if it lies fully inside ONE merged interval and its length is within [min_booking_minutes, max_booking_minutes]. get_slot_status (UNAVAILABLE), POST /listings/search, POST /bookings and negotiation acceptance must ALL use this function. The browser never computes availability; it displays what the API returns. Times typed by the owner are interpreted in the listing's timezone (default DISPLAY_TZ) with the existing tested time utility.

## A4. Endpoints (owner-only with ownership enforced unless stated)
- PUT /listings/{id}/availability: atomically replaces the availability config (mode, validity, rules, windows, min/max length). Validates everything; returns the saved config plus `affected_future_bookings` (count of existing future RESERVED bookings that now fall outside availability).
- POST /listings/{id}/blocks and DELETE /listings/{id}/blocks/{block_id}.
- POST /listings/{id}/quick-sell { hours (1..12) | until_local_time }: creates a dated window starting now (rounded down to the minute), only for APPROVED, non-paused listings; returns the window.
- GET /listings/{id}/availability?from=&to= (public, max 31 days): the merged available intervals and the busy periods (booked windows without any personal data). Used by the Spot page and the editor preview.
- Existing bookings are never cancelled or changed by availability edits. They are honored; the editor shows how many future bookings are outside the new availability and says they stay valid. An OPEN negotiation whose window is no longer available is revalidated when someone tries to accept, and becomes UNAVAILABLE with a SYSTEM event (SPEC_V3 section 7).

## A5. Search additions (extends SPEC_V3 section 5)
Qualification uses availability_intervals and the min/max length. Each result also returns `available_until` (end of the merged interval containing the requested start) so cards can say "Free until 18:00". Excluded: listings with no interval covering the whole window.

## A6. UI (replaces the editor part of SPEC_V3 section 8)
"Sell your spot" wizard (#/host-edit, new listing) with 4 steps and a stepper: (1) Spot details (title, locality, private address, map pin, capacity, vehicle types); (2) When can people park? Two big choice cards: "All the time" and "Set times". Set times offers presets (Weekdays office hours 09:00-18:00, Nights 20:00-08:00, Weekends all day, Custom), a weekly grid (day rows with add/remove time ranges and "copy to other days"), a list of one-off date windows with date and time pickers, and a validity picker (From date, Until date or "until I pause it"); (3) Price and rules (price per hour, bike price, negotiable switch, private auto-accept price, min and max booking length); (4) Review: a plain-language summary sentence ("Available Mon to Fri, 09:00 to 18:00, from 4 Dec until you pause it"), a 14-day preview strip drawn from GET /listings/{id}/availability (or a preview call for unsaved drafts that does not create anything), warnings (for example "no availability in the next 14 days"), then Submit for approval.
Editing an existing listing uses the same sections as tabs. Also on My Listings cards: a Quick sell button ("Free for the next 2h / 4h / until 6 PM / today") with a confirm modal and an Active-now countdown chip, a Pause/Resume switch, and a Blocks panel ("I need my spot back": date/time range, reason) with the list of blocks.
Every time shown in the editor states the timezone. Validation is inline and the server stays authoritative. Animations (GSAP, reduced-motion aware): step slide, preview strip bars growing in, chips popping on add, countdown ring on Quick sell.

## A7. Seed (extends SPEC_V3 section 9)
Mix the modes across seed listings: 3 ALWAYS, 6 weekly office-hours, 2 overnight, 2 weekend-only, 2 with an extra dated window, 1 with a block today, 1 with available_until in the future. Deterministic.

## A8. Acceptance additions
N1 adds: availability endpoints and the wizard work; ownership enforced; unit tests for ALWAYS, weekly, overnight across midnight and across week boundary, "24:00", merging of touching windows (booking 11:00-13:00 fits 09-12 + 12-18), dated window outside weekly hours, validity bounds, block splitting an interval, min/max length, overlapping rules rejected, a DST-transition test using an America/New_York listing around 1 Nov 2026 and 8 Mar 2027 (actual transitions in those zones), and editing availability not altering existing bookings (affected_future_bookings reported).
N2 adds: search returns available_until correctly, and a CONSISTENCY test over 200 random windows on the seed data proves: search qualifies a listing for a window if and only if POST /bookings for that window (fresh user, no race) succeeds with a slot from that listing, and get_slot_status agrees (UNAVAILABLE exactly when outside availability).
N3/N4 add: quick sell makes the listing searchable for that window and bookable; accept after availability was removed gives UNAVAILABLE and offers alternatives.
Playwright: owner completes the wizard in each mode, quick sells, adds a block, and a driver search reflects every change.

// services/bookingsService.ts
//
// ─── BOOKINGS SERVICE ────────────────────────────────────────────────────────
//
// All async functions make calls to the Supabase "bookings" table.
// Pure helpers (bookingToRoomStatus, derivePaymentStatus) remain synchronous.
//
// DATA MAPPING
//   DB stores:  booking_ref ("BK-1041"), room_id (UUID), primary_guest_id (UUID)
//   UI expects: id ("BK-1041"), roomNumber ("204"), guestName ("James Whitfield")
//
//   Reads:  SELECT bookings JOIN rooms JOIN guests JOIN booking_guests → MockBooking
//   Writes: translate MockBooking fields to DB column names / UUIDs
//
// GUEST HANDLING ON BOOKING CREATION
//   The UI captures guest name + phone (not a guest UUID).
//   createBooking() does a find-or-create lookup on the guests table by phone
//   so every booking is always linked to a proper guest profile.
//
// ─────────────────────────────────────────────────────────────────────────────

import { supabase }             from "@/lib/supabase";
import { paged } from "@/lib/paged";
import type { SupabaseClient } from "@supabase/supabase-js";
import { deriveBookingSpan }    from "@/lib/bookingSpan";
import { activeRooms }          from "@/lib/bookingRooms";
import {
  type MockBooking,
  type BookingStatus,
  type BookingRoomStatus,
  type BookingRoom,
  type BookingExtraCharge,
  type PaymentStatus,
  type PaymentMethod,
  type RoomStatus,
  type CheckoutOverride,
  type AdditionalGuest,
  type CreateBookingInput,
  type Refund,
  type RefundStatus,
  isPlaceholderEmail,
} from "@/lib/mockData";

// ─────────────────────────────────────────────────────────────
// RAW ROW TYPES  (shapes returned by Supabase with joins)
// ─────────────────────────────────────────────────────────────

/** One booking_rooms row as returned by the nested JOIN in BOOKING_SELECT. */
type BookingRoomRow = {
  id:                     string;
  booking_id:             string;
  room_id:                string;
  check_in_date:          string;
  check_out_date:         string;
  nights:                 number;
  room_category:          string;   // lowercase enum, e.g. "deluxe"
  booking_rate:           number;
  status:                 string;   // lowercase enum, e.g. "confirmed"
  actual_checkout_date:   string | null;
  early_nights_deducted:  number;   // NOT NULL DEFAULT 0 in DB
  early_deduction_amount: number;   // NOT NULL DEFAULT 0 in DB
  confirmed_at:           string | null;
  checked_in_at:          string | null;
  checked_out_at:         string | null;
  cancelled_at:           string | null;
  // Nested JOIN from rooms table
  rooms: { room_number: string; category: string } | null;
};

/** One booking_extra_charges row as returned by the nested JOIN in BOOKING_SELECT. */
type BookingExtraChargeRow = {
  id:              string;
  booking_room_id: string | null;
  amount:          number;
  reason:          string;
  charge_type:     string | null;
  applied_at:      string;
};

type BookingRow = {
  id:                       string;   // UUID
  booking_ref:              string;   // "BK-1041"
  status:                   string;   // lowercase enum
  check_in_date:            string;   // "2026-04-22"
  check_out_date:           string;
  nights:                   number;
  room_category_at_booking: string;   // lowercase enum
  total_guests:             number;
  total_amount:             number;
  paid_amount:              number;
  payment_status:           string;   // lowercase enum
  fixed_rate:               number | null;
  booking_rate:             number | null;
  extra_charge_amount:      number | null;
  extra_charge_reason:      string | null;
  override_checkout:        boolean;
  override_reason:          string | null;
  override_by:              string | null;
  override_at:              string | null;
  confirmed_at:             string | null;
  checked_in_at:            string | null;
  checked_out_at:           string | null;
  cancelled_at:             string | null;
  // ── Legacy early checkout + additional discount (bookings table) ──
  actual_checkout_date:       string | null;
  early_nights_deducted:      number | null;
  early_deduction_amount:     number | null;
  additional_discount_amount: number | null;
  additional_discount_reason: string | null;
  additional_discount_by:     string | null;
  additional_discount_at:     string | null;
  last_payment_method:        string | null;
  booked_by_employee_id:      string | null;
  created_at:               string;
  updated_at:               string;
  // ── Joined relations ──────────────────────────────────────
  // FK join on booked_by_employee_id — to-one, object (same shape as guests)
  booked_by?: { id: string; full_name: string } | null;
  booking_rooms:          BookingRoomRow[];
  booking_extra_charges:  BookingExtraChargeRow[];
  guests: { id: string; name: string; phone: string; email: string } | null;
  booking_guests: Array<{
    name:        string;
    nationality: string | null;
    sort_order:  number;
  }>;
};

// ─────────────────────────────────────────────────────────────
// ENUM MAPS  (DB ↔ Frontend)
// ─────────────────────────────────────────────────────────────

const DB_TO_BOOKING_STATUS: Record<string, BookingStatus> = {
  confirmed:          "Confirmed",
  checked_in:         "Checked In",
  checked_out:        "Checked Out",
  checked_out_early:  "Checked Out",   // early checkout collapses to "Checked Out" in the UI
  cancelled:          "Cancelled",
  no_show:            "No Show",
};

const BOOKING_STATUS_TO_DB: Record<BookingStatus, string> = {
  "Confirmed":   "confirmed",
  "Checked In":  "checked_in",
  "Checked Out": "checked_out",
  "Cancelled":   "cancelled",
  "No Show":     "no_show",
};

const DB_TO_PAYMENT_STATUS: Record<string, PaymentStatus> = {
  unpaid:     "Unpaid",
  partial:    "Partial",
  paid:       "Paid",
  cancelled:  "Cancelled",
};

const DB_TO_BOOKING_ROOM_STATUS: Record<string, BookingRoomStatus> = {
  confirmed:          "Confirmed",
  checked_in:         "Checked In",
  checked_out:        "Checked Out",
  checked_out_early:  "Checked Out Early",
  cancelled:          "Cancelled",
  no_show:            "No Show",
};

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// ─────────────────────────────────────────────────────────────
// DATE HELPERS
// ─────────────────────────────────────────────────────────────

/**
 * DB DATE string → UI display string
 * "2026-04-22" → "Apr 22, 2026"
 */
function formatDateForDisplay(isoDate: string): string {
  // Append T12:00:00 so the Date isn't interpreted as midnight UTC,
  // which can roll back one calendar day in negative-offset timezones.
  return new Date(`${isoDate}T12:00:00`).toLocaleDateString("en-US", {
    month: "short",
    day:   "numeric",
    year:  "numeric",
  });
}

/**
 * UI display string → DB DATE string
 * "Apr 22, 2026" → "2026-04-22"
 */
function parseDisplayDate(display: string): string {
  const d = new Date(display);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

// ─────────────────────────────────────────────────────────────
// ROW MAPPERS
// ─────────────────────────────────────────────────────────────

/** Maps one BookingRoomRow (from nested JOIN) to the BookingRoom frontend type. */
function mapBookingRoom(row: BookingRoomRow): BookingRoom {
  return {
    id:           row.id,
    bookingId:    row.booking_id,
    roomId:       row.room_id,
    roomNumber:   row.rooms?.room_number ?? "",
    roomCategory: cap(row.room_category),
    checkIn:      formatDateForDisplay(row.check_in_date),
    checkOut:     formatDateForDisplay(row.check_out_date),
    checkInISO:   row.check_in_date,
    checkOutISO:  row.check_out_date,
    nights:       row.nights,
    bookingRate:  row.booking_rate,
    status:       DB_TO_BOOKING_ROOM_STATUS[row.status] ?? "Confirmed",
    actualCheckoutDate:   row.actual_checkout_date  ?? undefined,
    earlyNightsDeducted:  row.early_nights_deducted,
    earlyDeductionAmount: row.early_deduction_amount,
    confirmedAt:  row.confirmed_at  ?? undefined,
    checkedInAt:  row.checked_in_at  ?? undefined,
    checkedOutAt: row.checked_out_at ?? undefined,
    cancelledAt:  row.cancelled_at   ?? undefined,
  };
}

function mapBooking(row: BookingRow): MockBooking {
  const override: CheckoutOverride | undefined = row.override_checkout
    ? {
        used:           true,
        reason:         row.override_reason ?? "",
        by:             "Admin",   // TODO: look up real user name when auth is added
        overrideUsedAt: row.override_at ?? undefined,
      }
    : undefined;

  // ── Map per-room junction rows ────────────────────────────
  const rooms: BookingRoom[] = (row.booking_rooms ?? []).map(mapBookingRoom);

  // ── Map extra charges ─────────────────────────────────────
  const extraCharges: BookingExtraCharge[] = (row.booking_extra_charges ?? [])
    .map(ec => ({
      id:             ec.id,
      bookingId:      row.id,
      bookingRoomId:  ec.booking_room_id ?? undefined,
      amount:         ec.amount,
      reason:         ec.reason,
      chargeType:     ec.charge_type ?? undefined,
      appliedAt:      ec.applied_at,
    }));

  // ── Backward-compat shims — sourced from the REPRESENTING room ──
  // BK-2077: rows[0] could be a cancelled row, so the card-level
  // roomNumber/roomCategory named a phantom room. The representing row
  // comes from activeRooms() (active, else non-cancelled historical);
  // rows[0] remains only as a last-resort fallback for fully-cancelled
  // bookings, whose labels should come from primaryRoomLabel() anyway.
  // For multi-room bookings, callers that need per-room detail read
  // booking.rooms[i] directly.
  const r0 = activeRooms(rooms)[0] ?? rooms[0];

  // Booking-level stay span — earliest check-in … latest check-out … nights —
  // derived through the shared helper so this matches the optimistic writers.
  const span = deriveBookingSpan(rooms);

  return {
    id:           row.booking_ref,
    guestName:    row.guests?.name    ?? "",
    phone:        row.guests?.phone   ?? "",
    email:        row.guests?.email && !isPlaceholderEmail(row.guests.email)
                    ? row.guests.email
                    : undefined,
    guestId:      row.guests?.id ?? undefined,

    // ── New multi-room fields ─────────────────────────────────
    rooms,
    extraCharges,

    // ── Backward-compat shims (sourced from rooms[0]) ─────────
    roomNumber:   r0?.roomNumber   ?? "",
    roomCategory: r0?.roomCategory ?? cap(row.room_category_at_booking),
    checkIn:      span.checkInISO  ? formatDateForDisplay(span.checkInISO)  : (r0?.checkIn  ?? formatDateForDisplay(row.check_in_date)),
    checkOut:     span.checkOutISO ? formatDateForDisplay(span.checkOutISO) : (r0?.checkOut ?? formatDateForDisplay(row.check_out_date)),
    checkInISO:   span.checkInISO  ?? row.check_in_date  ?? undefined,
    checkOutISO:  span.checkOutISO ?? row.check_out_date ?? undefined,
    nights:       span.nights      ?? row.nights,
    bookingRate:  r0?.bookingRate  ?? row.booking_rate   ?? undefined,

    // ── Fields that remain on the bookings table ──────────────
    status:       DB_TO_BOOKING_STATUS[row.status] ?? "Confirmed",
    payment:      DB_TO_PAYMENT_STATUS[row.payment_status] ?? "Unpaid",
    totalAmount:  row.total_amount,
    amountPaid:   row.paid_amount,
    totalGuests:  row.total_guests,
    additionalGuests: (row.booking_guests ?? [])
      .slice()
      .sort((a, b) => a.sort_order - b.sort_order)
      .map(g => ({ name: g.name, nationality: g.nationality ?? "" })),
    checkoutOverride: override,
    fixedRate:          row.fixed_rate          ?? undefined,
    // Legacy scalar extra-charge columns — kept during transition.
    // New charges are in extraCharges[] (from booking_extra_charges table).
    extraChargeAmount:  row.extra_charge_amount ?? undefined,
    extraChargeReason:  row.extra_charge_reason ?? undefined,
    createdAt:    row.created_at,
    checkedInAt:  row.checked_in_at  ?? undefined,
    checkedOutAt: row.checked_out_at ?? undefined,

    // ── Early checkout shims (preferred source: rooms[0]) ─────
    // Falls back to legacy bookings columns for robustness (e.g.
    // if booking_rooms JOIN returns empty for an edge-case row).
    actualCheckoutDate:   r0?.actualCheckoutDate
                            ?? row.actual_checkout_date   ?? undefined,
    earlyNightsDeducted:  r0 ? r0.earlyNightsDeducted
                             : (row.early_nights_deducted  ?? undefined),
    earlyDeductionAmount: r0 ? r0.earlyDeductionAmount
                             : (row.early_deduction_amount ?? undefined),

    // ── Additional discount (bookings table only) ─────────────
    additionalDiscountAmount: row.additional_discount_amount ?? undefined,
    additionalDiscountReason: row.additional_discount_reason ?? undefined,
    additionalDiscountBy:     row.additional_discount_by     ?? undefined,
    additionalDiscountAt:     row.additional_discount_at     ?? undefined,
    lastPaymentMethod: (row.last_payment_method ?? undefined) as
      MockBooking["lastPaymentMethod"],

    // ── Sales attribution (Employee Sales Report) ─────────────
    bookedByEmployeeId:   row.booked_by_employee_id ?? undefined,
    bookedByEmployeeName: row.booked_by?.full_name  ?? undefined,
  };
}

// ─────────────────────────────────────────────────────────────
// SELECT FRAGMENT  (reused across queries)
// ─────────────────────────────────────────────────────────────
// rooms!room_id is intentionally dropped — room data now comes
// from the booking_rooms nested join. The bookings.room_id column
// is kept as a legacy backward-compat column but not joined here.
const BOOKING_SELECT = `
  *,
  guests!primary_guest_id ( id, name, phone, email ),
  booking_guests ( name, nationality, sort_order ),
  booking_rooms (
    id, booking_id, room_id,
    check_in_date, check_out_date, nights,
    room_category, booking_rate, status,
    actual_checkout_date, early_nights_deducted, early_deduction_amount,
    confirmed_at, checked_in_at, checked_out_at, cancelled_at,
    rooms ( room_number, category )
  ),
  booking_extra_charges ( id, booking_room_id, amount, reason, charge_type, applied_at ),
  booked_by:employees!booked_by_employee_id ( id, full_name )
`;

// ─────────────────────────────────────────────────────────────
// PURE HELPERS  (no DB call — used by context for local state)
// ─────────────────────────────────────────────────────────────

/**
 * Booking → Room status mapping (for local state sync).
 *   Confirmed   → Reserved
 *   Checked In  → Occupied
 *   Checked Out → Available
 *   Cancelled   → Available
 */
const BOOKING_TO_ROOM_STATUS: Partial<Record<BookingStatus, RoomStatus>> = {
  "Confirmed":   "Reserved",
  "Checked In":  "Occupied",
  "Checked Out": "Available",
  "Cancelled":   "Available",
};

export function bookingToRoomStatus(
  bookingStatus: BookingStatus
): RoomStatus | undefined {
  return BOOKING_TO_ROOM_STATUS[bookingStatus];
}

// Canonical home is lib/invoiceUtils (Phase 11 #28). Imported here for the
// one internal call site (updateBookingTotal, line ~1129) and re-exported to
// preserve the bookingsService.derivePaymentStatus surface used by 8
// HotelContext.tsx call sites — no changes needed there.
import { derivePaymentStatus } from "@/lib/invoiceUtils";
export { derivePaymentStatus };

// ─────────────────────────────────────────────────────────────
// READ
// ─────────────────────────────────────────────────────────────

/**
 * Fetch all bookings with room, guest, and additional-guest data.
 * Returns the most recent bookings first.
 */
export async function getAllBookings(): Promise<MockBooking[]> {
  // Paged (2026-11-03 cap incident): 1,349 bookings today — the un-paginated
  // select was ALREADY over PostgREST's 1,000-row cap, so the app silently
  // lacked the oldest ~349 bookings. .order("id") is the stable tiebreaker.
  const data = await paged<Record<string, unknown>>((a, b) => supabase
    .from("bookings")
    .select(BOOKING_SELECT)
    .order("created_at", { ascending: false })
    .order("id")
    .range(a, b) as never);
  return (data as BookingRow[]).map(mapBooking);
}

/**
 * Fetches a single booking by booking_ref (e.g. "BK-1037").
 * Returns null if no matching row — caller should 404 in that case.
 * Throws on DB error.
 */
export async function getBookingByRef(
  bookingRef: string,
  client: SupabaseClient = supabase,
): Promise<MockBooking | null> {
  const { data, error } = await client
    .from("bookings")
    .select(BOOKING_SELECT)
    .eq("booking_ref", bookingRef)
    .maybeSingle();

  if (error) {
    console.error("[getBookingByRef] query failed:");
    console.error("  bookingRef :", bookingRef);
    console.error("  message    :", error.message);
    console.error("  details    :", error.details);
    console.error("  hint       :", error.hint);
    console.error("  code       :", error.code);
    throw new Error(
      `[getBookingByRef] failed — ${error.message}` +
      (error.code    ? ` (code: ${error.code})`      : "") +
      (error.hint    ? ` | hint: ${error.hint}`       : "") +
      (error.details ? ` | details: ${error.details}` : ""),
    );
  }

  return data ? mapBooking(data as BookingRow) : null;
}

// ─────────────────────────────────────────────────────────────
// GUEST LOOKUP  (used internally by createBooking)
// ─────────────────────────────────────────────────────────────

// ─────────────────────────────────────────────────────────────
// DIAGNOSTIC HELPER  (internal — never exported)
// ─────────────────────────────────────────────────────────────

/**
 * Log every Supabase error field individually so the real failure reason
 * is always visible, even when the browser console collapses objects to "{}".
 */
function logSupabaseError(
  label: string,
  error: { message?: string; details?: string; hint?: string; code?: string } | null,
  status?: number,
  statusText?: string,
  payload?: unknown,
): never {
  console.error(`──────────── [createBooking] ${label} FAILED ────────────`);
  console.error("  message    :", error?.message    ?? "(none)");
  console.error("  details    :", error?.details    ?? "(none)");
  console.error("  hint       :", error?.hint       ?? "(none)");
  console.error("  code       :", error?.code       ?? "(none)");
  if (status     !== undefined) console.error("  HTTP status:", status, statusText ?? "");
  if (payload    !== undefined) console.error("  payload    :", payload);
  console.error("  full error :", error);
  console.error("────────────────────────────────────────────────────────");

  throw new Error(
    `[createBooking] ${label} failed — ${error?.message ?? "unknown error"}` +
    (error?.code    ? ` (code: ${error.code})`         : "") +
    (error?.hint    ? ` | hint: ${error.hint}`          : "") +
    (error?.details ? ` | details: ${error.details}`    : ""),
  );
}

// ─────────────────────────────────────────────────────────────
// GUEST CREATION  (used internally by createBooking)
// ─────────────────────────────────────────────────────────────

/**
 * Create a FRESH guest row for this booking and return its UUID.
 *
 * BUSINESS RULE (2026-07-31): phone numbers and email addresses are NOT
 * unique identifiers for guests. Staff members refer guests and give the
 * staff member's own phone/email as the contact, so one phone or email
 * legitimately appears on many unrelated bookings. Guests are therefore
 * NEVER matched, reused, deduplicated, or merged on contact details —
 * every booking inserts its own guest row. Booking identity is
 * bookings.booking_ref (DB-assigned). The guests_email_key unique index
 * was dropped live the same day, so duplicate emails insert cleanly.
 *
 * Email: the real email when provided, otherwise the
 * '<phone-digits>.noemail@hotel.local' placeholder — guests.email is
 * NOT NULL, so the placeholder must stay.
 */
async function createGuestForBooking(
  name: string,
  phone: string,
  email?: string,
): Promise<string> {
  const trimmedPhone = phone.trim();
  const trimmedEmail = email?.trim() || undefined;

  const placeholderEmail = `${trimmedPhone.replace(/\W/g, "")}.noemail@hotel.local`;
  const emailToUse = trimmedEmail ?? placeholderEmail;

  console.log("[createBooking] Step 1 — creating guest (no dedup), email:", emailToUse);

  const { data: created, error, status, statusText } = await supabase
    .from("guests")
    .insert({ name: name.trim(), phone: trimmedPhone, email: emailToUse })
    .select("id")
    .single();

  if (error || !created) {
    logSupabaseError("Step 1 — INSERT guests", error, status, statusText,
      { name: name.trim(), phone: trimmedPhone, email: emailToUse });
  }

  console.log("[createBooking] Step 1 — guest created:", created!.id);
  return created!.id;
}

// ─────────────────────────────────────────────────────────────
// CREATE
// ─────────────────────────────────────────────────────────────

/**
 * Create a booking in Supabase.
 *
 * Accepts a CreateBookingInput (the write-path type) rather than MockBooking
 * (the read/display type). This allows multi-room bookings: input.rooms[] maps
 * directly to the p_rooms[] parameter of create_booking_with_rooms RPC.
 *
 * Steps:
 *   1.   Find or create the primary guest profile.
 *   2.   Resolve room UUID(s) from room_number(s) via a single IN query.
 *   2.5. Overlap check for every room in the booking.
 *   3.   Call create_booking_with_rooms RPC (booking + booking_rooms + rooms.status
 *        + initial payment — all in one atomic transaction).
 *   3.5. Non-fatal UPDATE bookings.fixed_rate (RPC doesn't write this column).
 *   4.   Insert additional guests into booking_guests.
 *   5.   Re-fetch with all joins and return mapBooking().
 */
export async function createBooking(
  input: CreateBookingInput,
): Promise<MockBooking> {
  console.log(
    "[createBooking] Starting — booking_ref (client-assigned):", input.id,
    "| guest:", input.primaryGuest.name,
    "| rooms:", input.rooms.map(r => r.roomNumber).join(", "),
  );

  // ── Step 1 — Create the primary guest row (always fresh, never matched) ───
  const guestId = await createGuestForBooking(
    input.primaryGuest.name,
    input.primaryGuest.phone,
    input.primaryGuest.email,
  );

  // ── Step 2 — Resolve room UUID(s) via single IN query ─────────────────────
  const roomNumbers = input.rooms.map(r => r.roomNumber);
  console.log("[createBooking] Step 2 — looking up rooms:", roomNumbers.join(", "));

  const {
    data:       roomRows,
    error:      roomErr,
    status:     roomStatus,
    statusText: roomStatusText,
  } = await supabase
    .from("rooms")
    .select("id, room_number")
    .in("room_number", roomNumbers);

  if (roomErr) {
    logSupabaseError(
      `Step 2 — SELECT rooms (room_numbers: ${roomNumbers.join(", ")})`,
      roomErr, roomStatus, roomStatusText,
    );
  }

  // Build roomNumber → UUID map; verify every requested room was found
  const roomUUIDMap = new Map<string, string>(
    (roomRows ?? []).map(r => [r.room_number as string, r.id as string]),
  );
  for (const r of input.rooms) {
    if (!roomUUIDMap.has(r.roomNumber)) {
      logSupabaseError(
        `Step 2 — room not found (room_number=${r.roomNumber})`,
        null, undefined, undefined,
      );
    }
  }
  console.log("[createBooking] Step 2 — resolved UUIDs:", Object.fromEntries(roomUUIDMap));

  // ── Step 2.5 — Overlap / double-booking check (per room) ──────────────────
  //
  // Query booking_rooms for any active row on each room whose dates overlap
  // the requested range using the half-open interval rule:
  //   existing.check_in_date  < new.check_out_date   (existing starts before new ends)
  //   existing.check_out_date > new.check_in_date    (existing ends after new starts)
  //
  // "Checked Out" and "Cancelled" are excluded. Same-day checkout→check-in is
  // ALLOWED: check_in_date of the new booking equals check_out_date of the old,
  // so `existing.check_out_date > new.check_in_date` is FALSE (equal, not >).
  //
  // Layer A (UI useMemo) and Layer B (handleSubmit guard) have already run;
  // this is the final DB-level guard against race conditions.
  for (const roomInput of input.rooms) {
    const roomUUID = roomUUIDMap.get(roomInput.roomNumber)!;
    console.log(
      `[createBooking] Step 2.5 — overlap check: room ${roomInput.roomNumber}` +
      ` (uuid: ${roomUUID}) ${roomInput.checkIn} → ${roomInput.checkOut}`,
    );

    const { data: conflictRows, error: conflictErr } = await supabase
      .from("booking_rooms")
      .select("check_in_date, check_out_date, status, bookings!booking_id(booking_ref)")
      .eq("room_id", roomUUID)
      .in("status", ["confirmed", "checked_in"])
      .lt("check_in_date", roomInput.checkOut)   // existing starts before new ends
      .gt("check_out_date", roomInput.checkIn);  // existing ends after new starts

    if (conflictErr) {
      // Non-fatal: UI layers already checked; log and proceed.
      console.warn(
        `[createBooking] Step 2.5 — overlap query failed for room ${roomInput.roomNumber}, proceeding:`,
        conflictErr.message,
      );
    } else if (conflictRows && conflictRows.length > 0) {
      const c = conflictRows[0];
      const cBookings = c.bookings as Array<{ booking_ref: string }>;
      const msg =
        `Room ${roomInput.roomNumber} is unavailable for this date range. ` +
        `Existing booking ${cBookings[0]?.booking_ref ?? "unknown"} covers ` +
        `${c.check_in_date} – ${c.check_out_date} (status: ${c.status}). ` +
        `Please select another room or different dates.`;
      console.error("[createBooking] Step 2.5 — BLOCKED:", msg);
      throw new Error(msg);
    } else {
      console.log(`[createBooking] Step 2.5 — room ${roomInput.roomNumber} is available`);
    }
  }

  // ── Step 3 — create_booking_with_rooms RPC ───────────────────────────────
  // Atomically INSERTs:
  //   • bookings row        (status = confirmed, booking_ref = input.id)
  //   • booking_rooms row(s) with per-room rate, dates, and nights
  //   • rooms.status        → reserved for each room
  //   • payments row        (when p_initial_payment > 0 AND p_payment_method IS NOT NULL)
  // Returns the new booking UUID.
  //
  // NOTE: The RPC does NOT write fixed_rate (no booking_rooms equivalent).
  //       Step 3.5 below handles that as a non-fatal follow-up UPDATE.
  const roomsPayload = input.rooms.map(roomInput => ({
    room_id:        roomUUIDMap.get(roomInput.roomNumber)!,
    check_in_date:  roomInput.checkIn,
    check_out_date: roomInput.checkOut,
    nights:         roomInput.nights,
    category:       roomInput.roomCategory.toLowerCase(),
    rate:           roomInput.bookingRate ?? roomInput.fixedRate ?? 0,
  }));

  console.log(
    "[createBooking] Step 3 — RPC create_booking_with_rooms" +
    ` | booking_ref: ${input.id}` +
    ` | total_amount: ${input.totalAmount}` +
    ` | rooms:`, roomsPayload,
  );

  const { data: bookingUUID, error: rpcErr } = await supabase.rpc(
    "create_booking_with_rooms",
    {
      p_booking_ref:      input.id,
      p_primary_guest_id: guestId,
      p_total_guests:     input.totalGuests,
      p_rooms:            roomsPayload,
      p_total_amount:     input.totalAmount,
      p_initial_payment:  input.amountPaid > 0 ? input.amountPaid        : 0,
      p_payment_method:   input.amountPaid > 0 ? input.amountPaidMethod  : null,
      p_recorded_by:      null,
      p_status:           BOOKING_STATUS_TO_DB[input.status] ?? "confirmed",
      p_booked_by_employee_id: input.bookedByEmployeeId ?? null,
    },
  );

  if (rpcErr || !bookingUUID) {
    logSupabaseError(
      "Step 3 — RPC create_booking_with_rooms",
      rpcErr,
      undefined,
      undefined,
      { p_booking_ref: input.id, rooms: roomsPayload },
    );
  }

  console.log("[createBooking] Step 3 — RPC succeeded, booking UUID:", bookingUUID);

  // ── Step 3.5 — UPDATE bookings.fixed_rate (non-fatal) ─────────────────────
  // fixed_rate is a booking-level concept with no booking_rooms equivalent.
  // mapBooking() reads row.fixed_rate directly, so it must be written here.
  // For multi-room bookings we use rooms[0]'s fixedRate — a v1 simplification
  // (all rooms share one published-rate audit entry on the bookings row).
  // Non-fatal: the booking is already committed; a missed fixed_rate is
  // cosmetic — it resolves on next page load via mapBooking's fallback chain.
  const primaryFixedRate = input.rooms[0]?.fixedRate;
  if (primaryFixedRate != null && primaryFixedRate > 0) {
    const { error: frErr } = await supabase
      .from("bookings")
      .update({ fixed_rate: primaryFixedRate })
      .eq("id", bookingUUID as string);

    if (frErr) {
      console.warn(
        "[createBooking] Step 3.5 — UPDATE bookings.fixed_rate FAILED (non-fatal):",
        frErr.message, "| booking UUID:", bookingUUID,
      );
    } else {
      console.log("[createBooking] Step 3.5 — fixed_rate written:", primaryFixedRate);
    }
  } else {
    console.log("[createBooking] Step 3.5 — no fixed_rate to write, skipping");
  }

  // ── Step 4 — Insert additional guests ─────────────────────────────────────
  if (input.additionalGuests.length > 0) {
    const guestRows = input.additionalGuests.map((g, i) => ({
      booking_id:  bookingUUID as string,
      name:        g.name,
      nationality: g.nationality || null,
      sort_order:  i,
    }));

    console.log("[createBooking] Step 4 — INSERT booking_guests, rows:", guestRows);

    const {
      error: agErr,
      status: agStatus,
      statusText: agStatusText,
    } = await supabase
      .from("booking_guests")
      .insert(guestRows);

    if (agErr) {
      logSupabaseError("Step 4 — INSERT booking_guests", agErr, agStatus, agStatusText, guestRows);
    }

    console.log("[createBooking] Step 4 — additional guests inserted:", guestRows.length);
  } else {
    console.log("[createBooking] Step 4 — no additional guests, skipping booking_guests insert");
  }

  // ── Step 5 — Re-fetch with all joins ──────────────────────────────────────
  console.log("[createBooking] Step 5 — re-fetching booking with joins, uuid:", bookingUUID);

  const {
    data: full,
    error: fetchErr,
    status: fetchStatus,
    statusText: fetchStatusText,
  } = await supabase
    .from("bookings")
    .select(BOOKING_SELECT)
    .eq("id", bookingUUID as string)
    .single();

  if (fetchErr || !full) {
    logSupabaseError("Step 5 — SELECT bookings (re-fetch with joins)", fetchErr, fetchStatus, fetchStatusText);
  }

  console.log("[createBooking] Step 5 — complete. Booking ref:", (full as BookingRow).booking_ref);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));
  return mapBooking(full as BookingRow);
}

// ─────────────────────────────────────────────────────────────
// UPDATE — BOOKING FIELDS
// ─────────────────────────────────────────────────────────────

/**
 * Per-room update for a single booking_rooms row.
 * id must be the booking_rooms.id UUID — never a new UUID.
 */
export type EditRoomInput = {
  id:           string;   // booking_rooms.id — identifies the row to UPDATE
  roomNumber:   string;
  roomCategory: string;
  checkInISO:   string;   // YYYY-MM-DD
  checkOutISO:  string;   // YYYY-MM-DD
  nights:       number;
  bookingRate:  number;
  // NOTE: fixed_rate is NOT a booking_rooms column — it lives on bookings (catalog-level).
  // Do not add it here; the service will reject the write with a schema-cache error.
};

/**
 * All editable booking fields — all optional so callers only pass what changed.
 * ISO date strings ("YYYY-MM-DD") for dates; no display-format parsing needed.
 *
 * Phase 6: per-room edits are now carried in rooms[]. The legacy single-room
 * fields (roomNumber, roomCategory, checkInISO, checkOutISO, fixedRate,
 * bookingRate) are REMOVED — room changes must go through rooms[].
 */
export type UpdateBookingPayload = {
  guestName?:          string;
  phone?:              string;
  email?:              string;    // empty string = leave email unchanged
  totalAmount?:        number;
  totalGuests?:        number;
  additionalGuests?:   AdditionalGuest[];
  rooms?:              EditRoomInput[];   // per-room updates by booking_rooms.id
};

/**
 * A single payment transaction row from the `payments` table.
 * amount is positive for inflows (guest payments) and negative for outflows
 * (refund disbursements inserted by the disburse_refund RPC).
 */
export type Payment = {
  id:         string;
  bookingId:  string;        // DB UUID — the booking this payment belongs to
  amount:     number;        // positive = inflow; negative = disbursement outflow
  method:     PaymentMethod;
  recordedBy: string | null; // auth.users UUID of the operator
  notes:      string | null;
  createdAt:  string;        // ISO timestamp, e.g. "2026-05-06T10:32:00+06:00"
};

/**
 * Edit a booking's fields in Supabase.
 *
 * @param bookingRef      "BK-1041" — human-readable booking reference
 * @param changes         only the fields being changed need to be included
 * @param currentGuestId  UUID from MockBooking.guestId; guest row is skipped if undefined
 *
 * Steps:
 *   1. Fetch current booking (UUID, room_id, paid_amount, dates, status).
 *   2. Per-room overlap pre-checks — UX-only fast path; mirrors the RPC guard
 *      (completed statuses + COALESCE(actual)) but the RPC is the boundary.
 *   3. Build bookings UPDATE payload (booking-level fields only).
 *   4. Per-room changes via apply_booking_room_changes RPC (atomic: overlap
 *      guard, server-derived nights, update_booking_total + payment_status
 *      trigger, booking-status re-sync). Room-status cascades after commit.
 *   7. Execute bookings UPDATE (booking-level fields, e.g. total_guests).
 *   Then guest fields UPDATE if changed, additional-guests replace,
 *   re-fetch with all joins, return mapBooking().
 */
export async function updateBooking(
  bookingRef: string,
  changes: UpdateBookingPayload,
  currentGuestId?: string,
): Promise<MockBooking> {
  console.log("[updateBooking] Starting — booking_ref:", bookingRef, "| changes:", changes);

  // ── Step 1 — Fetch current booking ─────────────────────────────────────
  const { data: current, error: curErr } = await supabase
    .from("bookings")
    .select("id, booking_ref, room_id, paid_amount, total_amount, status, check_in_date, check_out_date, booking_rooms(id, room_id)")
    .eq("booking_ref", bookingRef)
    .single();

  if (curErr || !current) {
    const msg = curErr?.message ?? "row not found";
    console.error("[updateBooking] Step 1 — SELECT bookings FAILED:", msg, curErr);
    throw new Error(`[updateBooking] Could not fetch booking ${bookingRef}: ${msg}`);
  }

  console.log("[updateBooking] Step 1 — uuid:", current.id,
    "| room_id:", current.room_id,
    "| paid:", current.paid_amount, "/ total:", current.total_amount,
    "| status:", current.status);

  // ── Step 2 — Per-room overlap checks ───────────────────────────────────
  // For each room in changes.rooms[] that has a changed room number or dates,
  // verify no other active booking covers that room+date window.
  // Always excludes the current booking itself via .neq(booking_id, current.id).
  if (changes.rooms && changes.rooms.length > 0) {
    for (const roomChange of changes.rooms) {
      // Resolve new room UUID from room_number.
      // maybeSingle() returns null (not an error) when 0 rows match,
      // giving a clean "does not exist" message instead of a Postgres error.
      const { data: roomRow, error: roomErr } = await supabase
        .from("rooms")
        .select("id")
        .eq("room_number", roomChange.roomNumber)
        .maybeSingle();

      if (roomErr) {
        console.error("[updateBooking] Step 2 — SELECT rooms FAILED:", roomErr.message);
        throw new Error(
          `[updateBooking] Could not look up room ${roomChange.roomNumber}: ${roomErr.message}`
        );
      }
      if (!roomRow) {
        throw new Error(
          `Room ${roomChange.roomNumber} does not exist in the rooms catalog.`
        );
      }

      const targetRoomId = roomRow.id;
      const ciISO = roomChange.checkInISO;
      const coISO = roomChange.checkOutISO;

      console.log(
        `[updateBooking] Step 2 — overlap check: room ${roomChange.roomNumber}` +
        ` (${targetRoomId}) | ${ciISO} → ${coISO} (excluding ${bookingRef})`
      );

      // UX pre-validation ONLY — the boundary is the apply_booking_room_changes
      // RPC (Step 4), whose guard runs atomically with the write. Mirrors the
      // RPC's semantics: completed stays (checked_out / checked_out_early)
      // block too, and a completed stay occupies through its ACTUAL checkout
      // date, not the scheduled one — COALESCE(actual_checkout_date,
      // check_out_date) expressed as a PostgREST .or() since the filter
      // language has no COALESCE. cancelled / no_show never block.
      const { data: conflicts, error: conflictErr } = await supabase
        .from("booking_rooms")
        .select("check_in_date, check_out_date, actual_checkout_date, status, bookings!booking_id(booking_ref)")
        .eq("room_id", targetRoomId)
        .in("status", ["confirmed", "checked_in", "checked_out", "checked_out_early"])
        .lt("check_in_date", coISO)
        .or(`and(actual_checkout_date.is.null,check_out_date.gt.${ciISO}),actual_checkout_date.gt.${ciISO}`)
        .neq("booking_id", current.id);    // ← exclude current booking by UUID

      if (conflictErr) {
        console.error("[updateBooking] Step 2 — overlap query FAILED:", conflictErr);
        throw new Error(
          "[updateBooking] Could not verify room availability — " + conflictErr.message
        );
      }

      if (conflicts && conflicts.length > 0) {
        const c = conflicts[0];
        const cBookings = c.bookings as Array<{ booking_ref: string }>;
        const coversUntil = c.actual_checkout_date ?? c.check_out_date;
        throw new Error(
          `Room ${roomChange.roomNumber} is unavailable for ${ciISO} – ${coISO}. ` +
          `Booking ${cBookings[0]?.booking_ref ?? "unknown"} covers ${c.check_in_date} – ${coversUntil} (${c.status}).`
        );
      }

      console.log(`[updateBooking] Step 2 — no conflicts for room ${roomChange.roomNumber}`);
    }
  }

  // ── Step 3 — Build bookings UPDATE payload (booking-level fields only) ────
  // total_amount is NOT taken from the client. It is server-computed in Step 5
  // after booking_rooms are updated, so the source of truth is always the DB.
  const bookingUpdate: Record<string, unknown> = {};
  if (changes.totalGuests !== undefined) bookingUpdate.total_guests = changes.totalGuests;

  // ── Step 4 — Per-room changes via apply_booking_room_changes RPC ────────
  // The RPC is the boundary (2026-08-20): the overlap guard (create-RPC
  // semantics — half-open [) ranges, COALESCE(actual_checkout_date,
  // check_out_date), completed statuses included), server-derived nights,
  // update_booking_total, and the booking-status re-sync all run atomically
  // in ONE statement — a guard rejection rolls back every row. Client-
  // supplied nights are ignored by the server. Step 2 above is UX
  // pre-validation only. This replaces the direct per-row UPDATEs that let
  // the edit flow back-date rooms over completed stays (3 of the 13
  // post-launch overlap pairs).
  if (changes.rooms && changes.rooms.length > 0) {
    // One RPC payload entry per editable row; room-status cascades (a purely
    // presentational rooms.status sync) run client-side AFTER the RPC commits.
    const rpcChanges: Array<Record<string, unknown>> = [];
    const cascades: Array<{ oldRoomId: string; newRoomId: string }> = [];

    for (const roomChange of changes.rooms) {
      // Resolve room UUID for this room_number.
      // maybeSingle() returns null (not an error) for 0 rows — gives a
      // clean log message instead of an opaque Postgres coerce error.
      const { data: roomRow, error: roomErr } = await supabase
        .from("rooms")
        .select("id")
        .eq("room_number", roomChange.roomNumber)
        .maybeSingle();

      if (roomErr) {
        console.error("[updateBooking] Step 4 — SELECT rooms FAILED for",
          roomChange.roomNumber, ":", roomErr.message);
        continue;   // skip this row — non-fatal, logged above
      }
      if (!roomRow) {
        console.error("[updateBooking] Step 4 — room does not exist in catalog:",
          roomChange.roomNumber);
        continue;   // skip this row — UI validation should have caught this
      }

      const newRoomUUID = roomRow.id;

      // Fetch the current booking_rooms row to detect room_id change.
      // maybeSingle() so a missing UUID gives a clean log rather than a
      // Postgres coerce error (shouldn't happen in practice — the id comes
      // from the live booking — but handles any race condition cleanly).
      const { data: currentBR, error: currentBRErr } = await supabase
        .from("booking_rooms")
        .select("id, room_id, status")
        .eq("id", roomChange.id)
        .eq("booking_id", current.id)   // defensive: ensure row belongs to this booking
        .maybeSingle();

      if (currentBRErr) {
        console.error("[updateBooking] Step 4 — SELECT booking_rooms FAILED for id",
          roomChange.id, ":", currentBRErr.message);
        continue;
      }
      if (!currentBR) {
        console.error("[updateBooking] Step 4 — booking_rooms row not found for id",
          roomChange.id, "(not in booking", current.id, ")");
        continue;
      }

      if (currentBR.status !== "confirmed") {
        console.warn("[updateBooking] Step 4 — SKIPPED locked row",
          roomChange.id, "| status:", currentBR.status);
        continue;   // defense in depth — UI should have blocked locked rows
      }

      rpcChanges.push({
        booking_room_id: roomChange.id,
        room_id:         newRoomUUID,
        check_in_date:   roomChange.checkInISO,
        check_out_date:  roomChange.checkOutISO,
        category:        roomChange.roomCategory.toLowerCase(),
        rate:            roomChange.bookingRate,
        // nights deliberately NOT sent — the RPC derives it and would ignore it
      });

      if (newRoomUUID !== currentBR.room_id) {
        cascades.push({ oldRoomId: currentBR.room_id, newRoomId: newRoomUUID });
      }
    }

    if (rpcChanges.length > 0) {
      console.log("[updateBooking] Step 4 — RPC apply_booking_room_changes | booking:",
        current.id, "| changes:", rpcChanges);

      const { error: rpcErr } = await supabase.rpc("apply_booking_room_changes", {
        p_booking_id: current.id,
        p_changes:    rpcChanges,
      });

      if (rpcErr) {
        console.error("──────────── [updateBooking] Step 4 — RPC apply_booking_room_changes FAILED ────────────");
        console.error("  message:", rpcErr.message, "| details:", rpcErr.details,
          "| hint:", rpcErr.hint, "| code:", rpcErr.code);
        console.error("────────────────────────────────────────────────────────────────────────────────────────");
        // The guard's rejection is user-facing ("Room X is unavailable …") —
        // surface it clean. Same for the paid-exceeds-total constraint, which
        // now aborts the WHOLE edit atomically (previously a client-side
        // post-write check).
        if (rpcErr.message.startsWith("Room ")) throw new Error(rpcErr.message);
        if (rpcErr.message.includes("chk_paid_not_exceed_total")) {
          throw new Error(
            `PHANTOM BOOKING WARNING — booking ${bookingRef}: the edited rooms ` +
            `total would fall below the recorded paid amount. Reduce the amount ` +
            `paid first via a payment adjustment, then lower the total.`
          );
        }
        throw new Error(
          `[updateBooking] apply_booking_room_changes RPC failed — ${rpcErr.message}` +
          (rpcErr.code    ? ` (code: ${rpcErr.code})`       : "") +
          (rpcErr.hint    ? ` | hint: ${rpcErr.hint}`        : "") +
          (rpcErr.details ? ` | details: ${rpcErr.details}`  : "")
        );
      }
      console.log("[updateBooking] Step 4 — RPC succeeded,", rpcChanges.length, "row(s) applied");
    }

    // Room status cascades — presentational rooms.status sync, AFTER the RPC
    // commits so a guard rejection never flips physical room statuses.
    for (const { oldRoomId, newRoomId } of cascades) {
      // Old room: free if no other active booking holds it
      const { data: otherRows, error: otherErr } = await supabase
        .from("booking_rooms")
        .select("id")
        .eq("room_id", oldRoomId)
        .in("status", ["confirmed", "checked_in"])
        .neq("booking_id", current.id)
        .limit(1);

      if (otherErr) {
        console.error("[updateBooking] Step 4 cascade — other-bookings check failed:", otherErr.message);
      }
      const oldRoomStatus = (otherRows && otherRows.length > 0) ? "reserved" : "available";
      const { error: oldRoomErr } = await supabase
        .from("rooms").update({ status: oldRoomStatus }).eq("id", oldRoomId);
      if (oldRoomErr)
        console.error("[updateBooking] Step 4 cascade — UPDATE old room FAILED:", oldRoomErr.message);
      else
        console.log("[updateBooking] Step 4 cascade — old room", oldRoomId, "→", oldRoomStatus);

      // New room: derive status from booking's current status
      const bookingStatus = DB_TO_BOOKING_STATUS[current.status] ?? "Confirmed";
      const newRoomStatus = (bookingToRoomStatus(bookingStatus) ?? "Reserved").toLowerCase();
      const { error: newRoomErr } = await supabase
        .from("rooms").update({ status: newRoomStatus }).eq("id", newRoomId);
      if (newRoomErr)
        console.error("[updateBooking] Step 4 cascade — UPDATE new room FAILED:", newRoomErr.message);
      else
        console.log("[updateBooking] Step 4 cascade — new room", newRoomId, "→", newRoomStatus);
    }
  } else {
    console.log("[updateBooking] Step 4 — no room-level changes, skipping RPC");
  }

  // ── Steps 5/6/6.5 — REMOVED (2026-08-20): now inside the RPC ────────────
  // apply_booking_room_changes calls update_booking_total, whose total_amount
  // UPDATE fires trg_sync_payment_status — total recompute AND payment_status
  // re-derivation happen server-side, atomically with the row writes. The old
  // client-side re-sum drifted from the canonical function (it included
  // cancelled rows and raced the write). The phantom-booking guard
  // (total < paid) is now the chk_paid_not_exceed_total constraint, which
  // aborts the whole edit inside the RPC's transaction — mapped to the
  // PHANTOM BOOKING message in the Step 4 error handler above.

  // ── Step 7 — Execute bookings UPDATE ─────────────────────────────────────
  // total_amount (when present) is the server-computed value from Step 5.
  // The optimistic value in HotelContext is replaced when the booking re-fetches.
  if (Object.keys(bookingUpdate).length > 0) {
    console.log("[updateBooking] Step 7 — UPDATE bookings, payload:", bookingUpdate);

    const { error: updErr, status: updStatus, statusText: updST } = await supabase
      .from("bookings")
      .update(bookingUpdate)
      .eq("booking_ref", bookingRef);

    if (updErr) {
      console.error("──────────── [updateBooking] Step 7 — UPDATE bookings FAILED ────────────");
      console.error("  message    :", updErr.message);
      console.error("  details    :", updErr.details);
      console.error("  hint       :", updErr.hint);
      console.error("  code       :", updErr.code);
      console.error("  HTTP status:", updStatus, updST);
      console.error("  payload    :", bookingUpdate);
      console.error("────────────────────────────────────────────────────────────────────────");
      throw new Error(
        `[updateBooking] UPDATE bookings failed — ${updErr.message}` +
        (updErr.code    ? ` (code: ${updErr.code})`       : "") +
        (updErr.hint    ? ` | hint: ${updErr.hint}`        : "") +
        (updErr.details ? ` | details: ${updErr.details}`  : ""),
      );
    }
    console.log("[updateBooking] Step 7 — booking updated");
  } else {
    console.log("[updateBooking] Step 7 — no booking-level changes, skipping UPDATE");
  }

  // ── Step 6 — Guest record UPDATE ────────────────────────────────────────
  // Direct UPDATE by guestId — edits this booking's own guest row in place.
  // Email: empty string in changes.email is treated as "leave unchanged" — placeholder
  // generation is a creation-time concern only, not applicable on edit.
  // Duplicate phones/emails are ALLOWED (business rule 2026-07-31: contact
  // details are not identity; guests_email_key was dropped) — no 23505 handling.
  const guestFieldsChanged =
    changes.guestName !== undefined ||
    changes.phone     !== undefined ||
    (changes.email !== undefined && changes.email.trim() !== "");

  if (guestFieldsChanged && currentGuestId) {
    const guestUpdate: Record<string, unknown> = {};
    if (changes.guestName !== undefined) guestUpdate.name  = changes.guestName.trim();
    if (changes.phone     !== undefined) guestUpdate.phone = changes.phone.trim();
    if (changes.email !== undefined && changes.email.trim() !== "") {
      guestUpdate.email = changes.email.trim();
    }

    console.log("[updateBooking] Step 7 — UPDATE guests, id:", currentGuestId, "| payload:", guestUpdate);

    const { error: gErr, status: gStatus, statusText: gST } = await supabase
      .from("guests")
      .update(guestUpdate)
      .eq("id", currentGuestId);

    if (gErr) {
      console.error("──────────── [updateBooking] Step 7 — UPDATE guests FAILED ────────────");
      console.error("  message    :", gErr.message);
      console.error("  details    :", gErr.details);
      console.error("  hint       :", gErr.hint);
      console.error("  code       :", gErr.code);
      console.error("  HTTP status:", gStatus, gST);
      console.error("  guestId    :", currentGuestId, "| payload:", guestUpdate);
      console.error("────────────────────────────────────────────────────────────────────────");
      throw new Error(
        `[updateBooking] Guest update failed — ${gErr.message}` +
        (gErr.code    ? ` (code: ${gErr.code})`       : "") +
        (gErr.hint    ? ` | hint: ${gErr.hint}`        : "") +
        (gErr.details ? ` | details: ${gErr.details}`  : ""),
      );
    }
    console.log("[updateBooking] Step 7 — guest updated:", currentGuestId);
  } else if (changes.guestName !== undefined || changes.phone !== undefined || changes.email !== undefined) {
    console.warn("[updateBooking] Step 7 — guest fields in changes but no currentGuestId; guest row NOT updated");
  }

  // ── Step 7.5 — Replace additional guests ────────────────────────────────
  // When additionalGuests is present in changes, DELETE all existing booking_guests
  // rows for this booking then re-INSERT the new list. Sort order is preserved by
  // the array index. An empty array means "remove all additional guests".
  if (changes.additionalGuests !== undefined) {
    console.log("[updateBooking] Step 7.5 — replacing booking_guests, count:", changes.additionalGuests.length);

    // 7.5a — Fetch booking UUID (needed for booking_guests FK)
    const { data: bRow, error: bRowErr } = await supabase
      .from("bookings")
      .select("id")
      .eq("booking_ref", bookingRef)
      .single();

    if (bRowErr || !bRow) {
      console.error("[updateBooking] Step 7.5 — could not fetch booking id:", bRowErr?.message);
      // Non-fatal: proceed without updating booking_guests
    } else {
      // 7.5b — DELETE existing rows
      const { error: delErr } = await supabase
        .from("booking_guests")
        .delete()
        .eq("booking_id", bRow.id);

      if (delErr) {
        console.error("[updateBooking] Step 7.5 — DELETE booking_guests failed:", delErr.message);
      } else if (changes.additionalGuests.length > 0) {
        // 7.5c — INSERT new rows
        const guestRows = changes.additionalGuests.map((g, i) => ({
          booking_id:  bRow.id,
          name:        g.name,
          nationality: g.nationality ?? null,
          sort_order:  i + 1,
        }));

        const { error: insErr } = await supabase
          .from("booking_guests")
          .insert(guestRows);

        if (insErr) {
          console.error("[updateBooking] Step 7.5 — INSERT booking_guests failed:", insErr.message);
        } else {
          console.log("[updateBooking] Step 7.5 — booking_guests replaced, rows:", guestRows.length);
        }
      } else {
        console.log("[updateBooking] Step 7.5 — no additional guests, booking_guests cleared");
      }
    }
  }

  // ── Step 8 — Re-fetch with all joins ────────────────────────────────────
  console.log("[updateBooking] Step 8 — re-fetching with joins, booking_ref:", bookingRef);

  const { data: full, error: reFetchErr } = await supabase
    .from("bookings")
    .select(BOOKING_SELECT)
    .eq("booking_ref", bookingRef)
    .single();

  if (reFetchErr || !full) {
    const msg = reFetchErr?.message ?? "row not found";
    console.error("[updateBooking] Step 8 — re-fetch FAILED:", msg);
    throw new Error(`[updateBooking] Re-fetch failed for ${bookingRef}: ${msg}`);
  }

  console.log("[updateBooking] Step 8 — complete:", (full as BookingRow).booking_ref);
  return mapBooking(full as BookingRow);
}

// ─────────────────────────────────────────────────────────────
// UPDATE — STATUS
// ─────────────────────────────────────────────────────────────

/**
 * Change a booking's status in Supabase.
 *
 * For "Confirmed" ↔ "Checked In" transitions this calls the
 * checkin_booking_atomic RPC, which atomically updates both
 * bookings.status and all booking_rooms.status rows in a single
 * transaction. This prevents the Phase 6 edit-modal lock state from
 * reading stale 'confirmed' rows after check-in.
 *
 * "Checked Out", "Checked Out Early", and "Cancelled" transitions are
 * handled by their dedicated RPCs (checkout_booking_room,
 * cancel_booking_room) which already cascade correctly. Those paths
 * do NOT go through this function — this is called only from the
 * booking-list "Check In" button (handleWorkflowAction → changeBookingStatus).
 * If they ever reach here, we fall back to a bare bookings UPDATE so
 * the existing RPC has already done the booking_rooms work upstream.
 *
 * The id parameter is the booking_ref ("BK-1041"), not the UUID.
 */
/** Result of the checked_in cascade — which rows flipped, which stay scheduled. */
export type CheckinCascadeResult = {
  checkedInCount: number;
  skipped: { roomNumber: string; checkInDate: string }[];
} | null;

export async function updateBookingStatus(
  id: string,
  newStatus: BookingStatus
): Promise<CheckinCascadeResult> {
  const dbStatus = BOOKING_STATUS_TO_DB[newStatus];

  // ── Confirmed ↔ Checked In: use atomic RPC ───────────────────────────────
  // The RPC handles bookings.status + booking_rooms.status in one transaction.
  if (newStatus === "Confirmed" || newStatus === "Checked In") {
    // Step 1: resolve booking_ref → UUID (RPC requires UUID)
    const { data: row, error: lookupErr } = await supabase
      .from("bookings")
      .select("id")
      .eq("booking_ref", id)
      .single();

    if (lookupErr || !row) {
      throw new Error(
        `[updateBookingStatus] Booking lookup failed for ref ${id}: ` +
        (lookupErr?.message ?? "not found")
      );
    }

    const { data: rpcData, error: rpcErr } = await supabase.rpc("checkin_booking_atomic", {
      p_booking_id:    row.id,
      p_target_status: dbStatus,   // 'confirmed' or 'checked_in'
    });

    if (rpcErr) {
      throw new Error(
        `[updateBookingStatus] checkin_booking_atomic RPC failed for ${id}: ` +
        rpcErr.message +
        (rpcErr.code    ? ` (code: ${rpcErr.code})`      : "") +
        (rpcErr.hint    ? ` | hint: ${rpcErr.hint}`       : "") +
        (rpcErr.details ? ` | details: ${rpcErr.details}` : "")
      );
    }

    if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));
    // BK-2118: the RPC now reports the per-row date cascade — N flipped,
    // future rows skipped (they stay Confirmed until their own date).
    if (newStatus === "Checked In" && rpcData && typeof rpcData === "object") {
      const d = rpcData as { checked_in_count?: number; skipped?: { room_number: string; check_in_date: string }[] };
      return {
        checkedInCount: d.checked_in_count ?? 0,
        skipped: (d.skipped ?? []).map(s => ({ roomNumber: s.room_number, checkInDate: s.check_in_date })),
      };
    }
    return null;
  }

  // ── All other transitions: REFUSED (2026-08-20, BK-1425 incident) ─────────
  // The old bare bookings UPDATE here was door 4 in the checkout-route
  // inventory: a status write that bypassed every guard. Checkout, early
  // departure, cancel, and no-show each have a dedicated guarded RPC — this
  // function serves ONLY the Confirmed ↔ Checked In pair above. Throwing
  // (not silently succeeding) is deliberate: see the "RLS-blocked writes
  // report SUCCESS" rule — a swallowed transition here would be the same
  // failure shape. The DB-side backstop is trg_guard_checkout_status.
  throw new Error(
    `[updateBookingStatus] Refusing bare status write to "${newStatus}" — ` +
    `use the dedicated guarded path (checkout_booking, checkout_booking_room, ` +
    `cancel_booking_room, or mark_booking_no_show).`
  );
}

// ─────────────────────────────────────────────────────────────
// UPDATE — PAYMENT
// ─────────────────────────────────────────────────────────────

/**
 * Record a payment against a booking.
 *
 * Inserts a row into the payments table.
 * The DB trigger fn_sync_paid_amount adds the amount to bookings.paid_amount,
 * and fn_sync_payment_status re-derives payment_status automatically.
 *
 * The id parameter is the booking_ref ("BK-1041"), not the UUID.
 */
export async function recordPayment(
  id: string,
  amount: number,
  method: PaymentMethod,
): Promise<void> {
  // ── Step 1: Resolve booking UUID from booking_ref ─────────────
  console.log("[recordPayment] Step 1 — looking up booking_ref:", id);

  const {
    data: booking,
    error: lookupErr,
    status: lookupStatus,
    statusText: lookupStatusText,
  } = await supabase
    .from("bookings")
    .select("id, total_amount, paid_amount, extra_charge_amount, early_deduction_amount, additional_discount_amount")
    .eq("booking_ref", id)
    .single();

  if (lookupErr) {
    console.error("──────────── [recordPayment] Step 1 — SELECT bookings FAILED ────────────");
    console.error("  message    :", lookupErr.message);
    console.error("  details    :", lookupErr.details);
    console.error("  hint       :", lookupErr.hint);
    console.error("  code       :", lookupErr.code);
    console.error("  HTTP status:", lookupStatus, lookupStatusText);
    console.error("  booking_ref:", id);
    console.error("────────────────────────────────────────────────────────────────────────");
    throw new Error(
      `[recordPayment] Booking lookup failed — ${lookupErr.message}` +
      (lookupErr.code    ? ` (code: ${lookupErr.code})`        : "") +
      (lookupErr.hint    ? ` | hint: ${lookupErr.hint}`         : "") +
      (lookupErr.details ? ` | details: ${lookupErr.details}`   : "")
    );
  }

  if (!booking) {
    // No error object but also no row — booking_ref not found
    throw new Error(`[recordPayment] Booking not found for booking_ref: ${id}`);
  }

  console.log("[recordPayment] Step 1 — booking found, uuid:", booking.id,
    "| paid:", booking.paid_amount, "/ total:", booking.total_amount);

  // ── Step 2: Clamp amount and insert into payments ─────────────
  // Mirror calcTrueDue formula — caps at the TRUE outstanding balance,
  // including extra charges, early-checkout deductions, and additional
  // discounts. Previous naive formula (total − paid) silently dropped
  // payments when extra charges existed (e.g. checkout surcharge added
  // after all room-rate payments were collected), breaking financial
  // integrity: optimistic React state diverged from DB paid_amount.
  const trueDue =
    booking.total_amount
    + ((booking.extra_charge_amount         as number | null) ?? 0)
    - ((booking.additional_discount_amount  as number | null) ?? 0)
    - booking.paid_amount;

  const safeAmount = Math.min(amount, trueDue);

  if (safeAmount <= 0) {
    // Positive amount requested but nothing genuinely owed — throw so that
    // HotelContext's .catch() can roll back the optimistic amountPaid update.
    // This prevents React state from permanently diverging from DB paid_amount.
    if (amount > 0) {
      throw new Error(
        `[recordPayment] No outstanding balance for booking ${id}. ` +
        `True due: ৳${trueDue}, Already paid: ৳${booking.paid_amount}, Requested: ৳${amount}`
      );
    }
    // amount = 0 is a legitimate no-op (e.g. ৳0 advance at booking creation)
    console.log("[recordPayment] amount is 0 — nothing to insert, returning.");
    return;
  }

  const paymentPayload = { booking_id: booking.id, amount: safeAmount, method };
  console.log("[recordPayment] Step 2 — INSERT into payments, payload:", paymentPayload);

  const {
    error: payErr,
    status: payStatus,
    statusText: payStatusText,
  } = await supabase
    .from("payments")
    .insert(paymentPayload);

  if (payErr) {
    console.error("──────────── [recordPayment] Step 2 — INSERT payments FAILED ────────────");
    console.error("  message    :", payErr.message);
    console.error("  details    :", payErr.details);
    console.error("  hint       :", payErr.hint);
    console.error("  code       :", payErr.code);
    console.error("  HTTP status:", payStatus, payStatusText);
    console.error("  payload    :", paymentPayload);
    console.error("────────────────────────────────────────────────────────────────────────");
    // Common causes:
    //   42501 — RLS blocks INSERT on payments for this role →
    //            add policy: INSERT ON payments FOR authenticated USING (true)
    //   23503 — FK violation: booking_id not found in bookings table
    //   23514 — CHECK constraint violation on amount value
    if (payErr.code === "42501") {
      console.error("[recordPayment] RLS BLOCK: authenticated role lacks INSERT on payments.",
        "Fix: add INSERT policy on payments table for the authenticated role.");
    }
    throw new Error(
      `[recordPayment] Payment insert failed — ${payErr.message}` +
      (payErr.code    ? ` (code: ${payErr.code})`       : "") +
      (payErr.hint    ? ` | hint: ${payErr.hint}`        : "") +
      (payErr.details ? ` | details: ${payErr.details}`  : "")
    );
  }

  console.log("[recordPayment] Step 2 — payment inserted successfully, amount:", safeAmount);
  // DB triggers fn_sync_paid_amount + fn_sync_payment_status update
  // bookings.paid_amount and bookings.payment_status automatically.
}

// ─────────────────────────────────────────────────────────────
// UPDATE — NORMAL CHECKOUT  (no outstanding balance)
// ─────────────────────────────────────────────────────────────

/**
 * Check out a booking that has no outstanding balance.
 *
 * Step 1 — Calls `checkout_booking_room` RPC (atomic):
 *   • Sets booking_rooms.status → checked_out
 *   • Sets rooms.status         → cleaning
 *   • Records actual_checkout_date + early deduction on the booking_rooms row
 *   • Advances bookings.status  → checked_out (when this is the last active room)
 *
 * Step 2 — Updates bookings table for fields the RPC doesn't own:
 *   extra_charge_amount/reason and additional_discount_* columns.
 *   Skipped entirely when neither is present.
 *
 * @param id                       booking_ref ("BK-1041"), not the UUID
 * @param bookingRoomId            booking_rooms.id for the room being checked out (rooms[0] for single-room bookings)
 * @param extraChargeAmount        additional amount charged at checkout (0 = none)
 * @param extraChargeReason        human-readable reason, e.g. "Mini-bar - 3 soft drinks"
 * @param actualCheckoutDate       ISO date (YYYY-MM-DD) the guest actually left
 * @param earlyNightsDeducted      number of unused nights deducted (0 if on-time/late)
 * @param earlyDeductionAmount     BDT amount deducted for early checkout (0 if none)
 * @param additionalDiscountAmount ad-hoc discount applied at checkout (0 = none)
 * @param additionalDiscountReason optional plain-text reason for the discount
 * @param additionalDiscountBy     auth.users UUID of who applied the discount (null if none)
 */
export async function checkoutNormal(
  id: string,
  extraChargeAmount: number,
  extraChargeReason: string | null,
  actualCheckoutDate: string,
  additionalDiscountAmount: number,
  additionalDiscountReason: string | null,
  additionalDiscountBy: string | null,
): Promise<void> {
  // ── Step 0 — Resolve booking_ref → UUID ──────────────────────────────────
  // checkout_booking RPC takes p_booking_id (UUID), not booking_ref.
  // Mirrors the cancelBooking pattern.
  console.log("[checkoutNormal] Step 0 — resolving booking_ref to UUID:", id);
  const { data: bookingRow, error: resolveErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", id)
    .single();

  if (resolveErr || !bookingRow) {
    throw new Error(
      `[checkoutNormal] booking ${id} not found — ` +
      (resolveErr?.message ?? "no row returned")
    );
  }

  const bookingUUID = (bookingRow as { id: string }).id;
  console.log("[checkoutNormal] Step 0 — resolved UUID:", bookingUUID);

  // ── Step 0.6 — Persist the extra charge BEFORE the RPC (2026-09-24,
  //     BK-1820 family): step 3.5's overpayment/auto-refund and the balance
  //     guard read bookings.extra_charge_amount — a post-RPC write meant the
  //     refund judged a total WITHOUT the in-modal charge. Same persist-
  //     before-RPC doctrine as the override audit and the BK-1713 payment.
  //     Raising extra_charge only widens chk_paid_not_exceed_total, so this
  //     write is always constraint-safe; if the RPC then fails, the charge
  //     stays recorded (it was a real billing decision). ──
  if (extraChargeAmount > 0) {
    const { error: exErr } = await supabase
      .from("bookings")
      .update({ extra_charge_amount: extraChargeAmount, extra_charge_reason: extraChargeReason || null })
      .eq("id", bookingUUID);
    if (exErr) {
      throw new Error(`[checkoutNormal] Could not record the extra charge before checkout — ${exErr.message}`);
    }
    console.log("[checkoutNormal] Step 0.6 — extra charge persisted:", extraChargeAmount);
  }

  // ── Step 1 — checkout_booking RPC ─────────────────────────────────────────
  // Atomically sets ALL active booking_rooms.status = checked_out,
  // ALL associated rooms.status = cleaning, recomputes total, and
  // advances bookings.status = checked_out.
  console.log(
    "[checkoutNormal] Step 1 — RPC checkout_booking" +
    ` | bookingUUID: ${bookingUUID}` +
    ` | actualCheckoutDate: ${actualCheckoutDate}` +
    ` | additionalDiscountAmount: ${additionalDiscountAmount}`
  );

  const { error: rpcErr } = await supabase.rpc("checkout_booking", {
    p_booking_id:                   bookingUUID,
    p_actual_checkout_date:         actualCheckoutDate         || null,
    p_additional_discount_amount:   additionalDiscountAmount   || 0,
    p_additional_discount_reason:   additionalDiscountReason   || null,
    p_additional_discount_by:       additionalDiscountBy       || null,
  });

  if (rpcErr) {
    console.error("──────────── [checkoutNormal] Step 1 — RPC checkout_booking FAILED ────────────");
    console.error("  message     :", rpcErr.message);
    console.error("  details     :", rpcErr.details);
    console.error("  hint        :", rpcErr.hint);
    console.error("  code        :", rpcErr.code);
    console.error("  bookingUUID :", bookingUUID);
    console.error("  booking_ref :", id);
    console.error("────────────────────────────────────────────────────────────────────────────────");
    // assert_checkout_allowed raises user-facing messages — surface clean.
    if (rpcErr.message.startsWith("Cannot check out")) throw new Error(rpcErr.message);
    throw new Error(
      `[checkoutNormal] checkout_booking RPC failed — ${rpcErr.message}` +
      (rpcErr.code    ? ` (code: ${rpcErr.code})`       : "") +
      (rpcErr.hint    ? ` | hint: ${rpcErr.hint}`        : "") +
      (rpcErr.details ? ` | details: ${rpcErr.details}`  : "")
    );
  }

  console.log("[checkoutNormal] Step 1 — RPC succeeded for booking_ref:", id);

  // ── Step 2 — RETIRED (2026-09-24): extra_charge_* moved to Step 0.6 so
  //     the RPC's refund/guard maths see it; additional_discount_* is
  //     written inside the RPC (step 3.6, #58b). Nothing remains here. ──
  const bookingsPayload: Record<string, unknown> = {};

  if (Object.keys(bookingsPayload).length > 0) {
    console.log("[checkoutNormal] Step 2 — UPDATE bookings, booking_ref:", id, "| payload:", bookingsPayload);

    const { error, status, statusText } = await supabase
      .from("bookings")
      .update(bookingsPayload)
      .eq("id", bookingUUID);

    if (error) {
      console.error("──────────── [checkoutNormal] Step 2 — UPDATE bookings FAILED ────────────");
      console.error("  message    :", error.message);
      console.error("  details    :", error.details);
      console.error("  hint       :", error.hint);
      console.error("  code       :", error.code);
      console.error("  HTTP status:", status, statusText);
      console.error("  booking_ref:", id);
      console.error("  payload    :", bookingsPayload);
      console.error("────────────────────────────────────────────────────────────────────");
      throw new Error(
        `[checkoutNormal] bookings update failed — ${error.message}` +
        (error.code    ? ` (code: ${error.code})`       : "") +
        (error.hint    ? ` | hint: ${error.hint}`        : "") +
        (error.details ? ` | details: ${error.details}`  : "")
      );
    }

    console.log("[checkoutNormal] Step 2 — extra charge / discount written for booking_ref:", id);

    // ── Step 3 — INSERT booking_extra_charges (table row for invoice display) ──
    // The scalar write (Step 2) drives all financial calculations (calcTrueDue,
    // fn_sync_payment_status, recordPayment). This INSERT creates the table row
    // that invoice and reservation pages use for itemised display.
    //
    // booking_room_id = null: booking-level charge, not attributed to a specific
    // room. Matches the column's nullable design intent:
    //   "NULL = booking-level charge; non-null = attributed to a specific room"
    // bookingUUID comes from Step 0 (no longer needed from Step 2 updateData).
    //
    // INSERT failure is logged but does NOT throw. The scalar already committed;
    // throwing here would roll back the client's optimistic state (worse UX).
    // Recovery: manual INSERT into booking_extra_charges using the logged values.
    if (extraChargeAmount > 0) {
      console.log("[checkoutNormal] Step 3 — INSERT booking_extra_charges" +
        ` | booking_id: ${bookingUUID} | amount: ${extraChargeAmount} | reason: ${extraChargeReason}`);
      const { error: insertErr } = await supabase
        .from("booking_extra_charges")
        .insert({
          booking_id:      bookingUUID,
          booking_room_id: null,
          amount:          extraChargeAmount,
          reason:          extraChargeReason || null,
          charge_type:     "other",
          applied_at:      new Date().toISOString(),
        });
      if (insertErr) {
        console.error("──────────── [checkoutNormal] Step 3 — INSERT booking_extra_charges FAILED ────────────");
        console.error("  message     :", insertErr.message);
        console.error("  details     :", insertErr.details);
        console.error("  hint        :", insertErr.hint);
        console.error("  code        :", insertErr.code);
        console.error("  booking_ref :", id);
        console.error("  booking_id  :", bookingUUID);
        console.error("  amount      :", extraChargeAmount);
        console.error("  reason      :", extraChargeReason);
        console.error("────────────────────────────────────────────────────────────────────────────────────────");
        // Do NOT throw — scalar committed. Recoverable with manual INSERT.
      } else {
        console.log("[checkoutNormal] Step 3 — booking_extra_charges INSERT succeeded for booking_ref:", id);
      }
    }
  } else {
    console.log("[checkoutNormal] Step 2 — no extra charges or discount, skipping bookings UPDATE");
  }

  console.log("[checkoutNormal] complete for booking_ref:", id);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));
}

// ─────────────────────────────────────────────────────────────
// UPDATE — ADMIN OVERRIDE CHECKOUT
// ─────────────────────────────────────────────────────────────

/**
 * Admin-only: check out a booking that has an outstanding balance.
 *
 * Step 1 — Calls `checkout_booking_room` RPC (atomic):
 *   • Sets booking_rooms.status → checked_out
 *   • Sets rooms.status         → cleaning
 *   • Records actual_checkout_date + early deduction on the booking_rooms row
 *   • Advances bookings.status  → checked_out (when this is the last active room)
 *
 * Step 2 — Updates bookings table for fields the RPC doesn't own:
 *   override audit fields (always written) + extra_charge_* + additional_discount_*.
 *
 * @param id                       booking_ref ("BK-1041"), not the UUID
 * @param bookingRoomId            booking_rooms.id for the room being checked out (rooms[0] for single-room bookings)
 * @param overrideReason           free-text reason entered by the admin
 * @param overrideBy               auth.users UUID of the admin performing the override
 * @param extraChargeAmount        additional amount charged at checkout (0 = none)
 * @param extraChargeReason        formatted reason string for the extra charge
 * @param actualCheckoutDate       ISO date (YYYY-MM-DD) the guest actually left
 * @param earlyNightsDeducted      number of unused nights deducted (0 if on-time/late)
 * @param earlyDeductionAmount     BDT amount deducted for early checkout (0 if none)
 * @param additionalDiscountAmount ad-hoc discount applied at checkout (0 = none)
 * @param additionalDiscountReason optional plain-text reason for the discount
 * @param additionalDiscountBy     auth.users UUID of who applied the discount (null if none)
 */
export async function checkoutWithOverride(
  id: string,
  overrideReason: string,
  overrideBy: string,
  extraChargeAmount?: number,
  extraChargeReason?: string | null,
  actualCheckoutDate?: string,
  additionalDiscountAmount?: number,
  additionalDiscountReason?: string | null,
  additionalDiscountBy?: string | null,
): Promise<void> {
  // The override reason is the SOLE record of why money was released past
  // the server-side balance guard — a blank must never be silently
  // substituted (four of the five historical overrides carry the old
  // "No reason provided" fallback). Client handlers validate first; this
  // is the backstop.
  if (!overrideReason.trim()) {
    throw new Error("An override reason is required — record why the outstanding balance is being released.");
  }

  // ── Step 0 — Resolve booking_ref → UUID ──────────────────────────────────
  // checkout_booking RPC takes p_booking_id (UUID), not booking_ref.
  // Mirrors the cancelBooking pattern.
  console.log("[checkoutWithOverride] Step 0 — resolving booking_ref to UUID:", id);
  const { data: bookingRow, error: resolveErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", id)
    .single();

  if (resolveErr || !bookingRow) {
    throw new Error(
      `[checkoutWithOverride] booking ${id} not found — ` +
      (resolveErr?.message ?? "no row returned")
    );
  }

  const bookingUUID = (bookingRow as { id: string }).id;
  console.log("[checkoutWithOverride] Step 0 — resolved UUID:", bookingUUID);

  // ── Step 0.5 — Persist override audit BEFORE the RPC (2026-08-20) ─────────
  // trg_guard_checkout_status blocks any active→checked_out(_early) status
  // flip while true due > 0 unless bookings.override_checkout is ALREADY
  // true — so the audit record must exist before the RPC flips the status.
  // trg_enforce_override_is_admin validates this flip server-side (admin
  // only, by/at stamped there). If the RPC then fails, the stamp stays —
  // deliberate (Arif, 2026-08-20): a stale override stamp is visible and
  // true (an admin DID authorize release), unlike a silently blocked one.
  // Extra charge rides in the same pre-RPC write (2026-09-24, BK-1820
  // family): step 3.5's refund maths and the guard must see it.
  const { error: ovErr } = await supabase
    .from("bookings")
    .update({
      override_checkout: true,
      override_reason:   overrideReason.trim(),   // non-empty — validated above and in the modal
      override_by:       overrideBy,
      override_at:       new Date().toISOString(),
      ...(extraChargeAmount && extraChargeAmount > 0
        ? { extra_charge_amount: extraChargeAmount, extra_charge_reason: extraChargeReason || null }
        : {}),
    })
    .eq("id", bookingUUID);

  if (ovErr) {
    console.error("──────────── [checkoutWithOverride] Step 0.5 — override-audit UPDATE FAILED ────────────");
    console.error("  message:", ovErr.message, "| details:", ovErr.details,
      "| hint:", ovErr.hint, "| code:", ovErr.code);
    console.error("────────────────────────────────────────────────────────────────────────────────────────");
    throw new Error(
      `[checkoutWithOverride] Could not record the override before checkout — ${ovErr.message}` +
      (ovErr.code ? ` (code: ${ovErr.code})` : "")
    );
  }
  console.log("[checkoutWithOverride] Step 0.5 — override audit persisted for:", id);

  // ── Step 1 — checkout_booking RPC ─────────────────────────────────────────
  // Atomically sets ALL active booking_rooms.status = checked_out,
  // ALL associated rooms.status = cleaning, recomputes total, and
  // advances bookings.status = checked_out.
  console.log(
    "[checkoutWithOverride] Step 1 — RPC checkout_booking" +
    ` | bookingUUID: ${bookingUUID}` +
    ` | actualCheckoutDate: ${actualCheckoutDate ?? "none"}` +
    ` | additionalDiscountAmount: ${additionalDiscountAmount ?? 0}`
  );

  const { error: rpcErr } = await supabase.rpc("checkout_booking", {
    p_booking_id:                   bookingUUID,
    p_actual_checkout_date:         actualCheckoutDate         || null,
    p_additional_discount_amount:   additionalDiscountAmount   ?? 0,
    p_additional_discount_reason:   additionalDiscountReason   ?? null,
    p_additional_discount_by:       additionalDiscountBy       ?? null,
    // Server-side balance guard (assert_checkout_allowed): the ONLY caller
    // that passes true. The RPC re-verifies the caller is an admin via
    // auth.uid() -> profiles.role, so this is a request, not a grant.
    p_override:                     true,
  });

  if (rpcErr) {
    console.error("──────────── [checkoutWithOverride] Step 1 — RPC checkout_booking FAILED ────────────");
    console.error("  message     :", rpcErr.message);
    console.error("  details     :", rpcErr.details);
    console.error("  hint        :", rpcErr.hint);
    console.error("  code        :", rpcErr.code);
    console.error("  bookingUUID :", bookingUUID);
    console.error("  booking_ref :", id);
    console.error("────────────────────────────────────────────────────────────────────────────────────");
    // assert_checkout_allowed raises user-facing messages — surface clean.
    if (rpcErr.message.startsWith("Cannot check out")) throw new Error(rpcErr.message);
    throw new Error(
      `[checkoutWithOverride] checkout_booking RPC failed — ${rpcErr.message}` +
      (rpcErr.code    ? ` (code: ${rpcErr.code})`       : "") +
      (rpcErr.hint    ? ` | hint: ${rpcErr.hint}`        : "") +
      (rpcErr.details ? ` | details: ${rpcErr.details}`  : "")
    );
  }

  console.log("[checkoutWithOverride] Step 1 — RPC succeeded for booking_ref:", id);

  // ── Step 2 — RETIRED (2026-09-24, BK-1820 family): the extra charge now
  //     rides in the Step 0.5 pre-RPC write so the RPC's refund maths and
  //     guard see it; additional_discount_* is written inside the RPC
  //     (step 3.6, #58b). Nothing remains here.
  const updatePayload: Record<string, unknown> = {};

  if (Object.keys(updatePayload).length > 0) {
  console.log("[checkoutWithOverride] Step 2 — UPDATE bookings, booking_ref:", id, "| payload:", updatePayload);

  const { error, status, statusText } = await supabase
    .from("bookings")
    .update(updatePayload)
    .eq("id", bookingUUID);

  if (error) {
    console.error("──────────── [checkoutWithOverride] Step 2 — UPDATE bookings FAILED ────────────");
    console.error("  message    :", error.message);
    console.error("  details    :", error.details);
    console.error("  hint       :", error.hint);
    console.error("  code       :", error.code);
    console.error("  HTTP status:", status, statusText);
    console.error("  booking_ref:", id);
    console.error("  payload    :", updatePayload);
    console.error("─────────────────────────────────────────────────────────────────────────────────");
    // Common causes:
    //   42501 — RLS blocks UPDATE on bookings for this role
    //   42703 — column does not exist (check override_checkout / override_reason /
    //            override_at column names in Supabase Table Editor → bookings table)
    if (error.code === "42501") {
      console.error("[checkoutWithOverride] RLS BLOCK: authenticated role lacks",
        "UPDATE permission on the bookings table.");
    }
    if (error.code === "42703") {
      console.error("[checkoutWithOverride] SCHEMA MISMATCH: one of the columns",
        "override_checkout / override_reason / override_at does not exist.",
        "Check the exact column names in Supabase → bookings table.");
    }
    throw new Error(
      `[checkoutWithOverride] bookings update failed — ${error.message}` +
      (error.code    ? ` (code: ${error.code})`       : "") +
      (error.hint    ? ` | hint: ${error.hint}`        : "") +
      (error.details ? ` | details: ${error.details}`  : "")
    );
  }
  }

  // ── Step 3 — INSERT booking_extra_charges (table row for invoice display) ──
  // The scalar write (Step 2) drives all financial calculations (calcTrueDue,
  // fn_sync_payment_status, recordPayment). This INSERT creates the table row
  // that invoice and reservation pages use for itemised display.
  //
  // INSERT failure is logged but does NOT throw. The scalar already committed;
  // throwing here would roll back the client's optimistic state (worse UX).
  // Recovery: manual INSERT into booking_extra_charges using the logged values.
  // booking_room_id = null: booking-level charge, not attributed to a specific
  // room. Matches the column's nullable design intent:
  //   "NULL = booking-level charge; non-null = attributed to a specific room"
  // bookingUUID comes from Step 0 (no longer needed from Step 2 updateData).
  if (extraChargeAmount && extraChargeAmount > 0) {
    console.log("[checkoutWithOverride] Step 3 — INSERT booking_extra_charges" +
      ` | booking_id: ${bookingUUID} | amount: ${extraChargeAmount} | reason: ${extraChargeReason}`);
    const { error: insertErr } = await supabase
      .from("booking_extra_charges")
      .insert({
        booking_id:      bookingUUID,
        booking_room_id: null,
        amount:          extraChargeAmount,
        reason:          extraChargeReason || null,
        charge_type:     "other",
        applied_at:      new Date().toISOString(),
      });
    if (insertErr) {
      console.error("──────────── [checkoutWithOverride] Step 3 — INSERT booking_extra_charges FAILED ────────────");
      console.error("  message     :", insertErr.message);
      console.error("  details     :", insertErr.details);
      console.error("  hint        :", insertErr.hint);
      console.error("  code        :", insertErr.code);
      console.error("  booking_ref :", id);
      console.error("  booking_id  :", bookingUUID);
      console.error("  amount      :", extraChargeAmount);
      console.error("  reason      :", extraChargeReason);
      console.error("──────────────────────────────────────────────────────────────────────────────────────────");
      // Do NOT throw — scalar committed. Recoverable with manual INSERT.
    } else {
      console.log("[checkoutWithOverride] Step 3 — booking_extra_charges INSERT succeeded for booking_ref:", id);
    }
  }

  console.log("[checkoutWithOverride] complete for booking_ref:", id);
  if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));
}

// ─────────────────────────────────────────────────────────────
// PAYMENTS FETCH
// ─────────────────────────────────────────────────────────────

/**
 * Fetches all payment rows for a booking, ordered oldest-first.
 * Returns an empty array if the booking has no payments yet.
 * Throws on DB error (caller should catch and show an error state).
 */
export async function getPaymentsByBookingRef(
  bookingRef: string,
  client: SupabaseClient = supabase,
): Promise<Payment[]> {
  // Step 1: resolve booking_ref → internal UUID
  const { data: bookingRow, error: bookingErr } = await client
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr) {
    // PGRST116 = no row found (.single() on zero rows). A missing booking
    // just means no payments — the page's getBookingByRef call is the source
    // of truth for whether the booking exists and will trigger notFound().
    if (bookingErr.code === "PGRST116") {
      console.warn(
        `[getPaymentsByBookingRef] booking not found: ${bookingRef} — returning empty payments`,
      );
      return [];
    }
    // Any other error is a real failure (RLS block, network, schema mismatch) — log and throw
    console.error("[getPaymentsByBookingRef] booking lookup failed:");
    console.error("  bookingRef :", bookingRef);
    console.error("  message    :", bookingErr.message  ?? "(none)");
    console.error("  details    :", bookingErr.details  ?? "(none)");
    console.error("  hint       :", bookingErr.hint     ?? "(none)");
    console.error("  code       :", bookingErr.code     ?? "(none)");
    throw new Error(`[getPaymentsByBookingRef] ${bookingErr.message}`);
  }
  // Supabase .single() returned null data without an error — shouldn't happen,
  // but guard defensively to avoid downstream null-deref
  if (!bookingRow) {
    console.warn(
      `[getPaymentsByBookingRef] booking not found: ${bookingRef} — returning empty payments`,
    );
    return [];
  }

  // Step 2: fetch all payments for that booking UUID, oldest first
  const { data, error } = await client
    .from("payments")
    .select("id, booking_id, amount, method, recorded_by, notes, created_at")
    .eq("booking_id", bookingRow.id)
    .order("created_at", { ascending: true });

  if (error) {
    console.error("[getPaymentsByBookingRef] payments fetch failed:");
    console.error("  bookingRef :", bookingRef);
    console.error("  booking_id :", bookingRow.id);
    console.error("  message    :", error.message  ?? "(none)");
    console.error("  details    :", error.details  ?? "(none)");
    console.error("  hint       :", error.hint     ?? "(none)");
    console.error("  code       :", error.code     ?? "(none)");
    throw new Error(
      `[getPaymentsByBookingRef] payments fetch failed — ${error.message}` +
      (error.code    ? ` (code: ${error.code})`       : "") +
      (error.hint    ? ` | hint: ${error.hint}`        : "") +
      (error.details ? ` | details: ${error.details}`  : ""),
    );
  }

  return (data ?? []).map(row => ({
    id:         row.id          as string,
    bookingId:  row.booking_id  as string,
    amount:     Number(row.amount),
    method:     row.method      as PaymentMethod,
    recordedBy: row.recorded_by as string | null,
    notes:      row.notes       ?? null,
    createdAt:  row.created_at  as string,
  }));
}

// ─────────────────────────────────────────────────────────────
// MID-STAY OPERATIONS  (Phase 7)
// ─────────────────────────────────────────────────────────────

/**
 * Adds a room to an existing booking by calling the add_room_to_booking RPC.
 *
 * Always passes p_room_status = 'confirmed' — the parent booking's status
 * is not cascaded to new rooms; the front-end uses checkin_booking_atomic
 * for whole-booking check-in transitions.
 *
 * Resolves booking_ref → booking UUID and room_number → room UUID + category
 * before calling the RPC.
 *
 * @param bookingRef  Display ref, e.g. "BK-1041"
 * @param roomNumber  Display number, e.g. "204"
 * @param checkIn     ISO date "YYYY-MM-DD"
 * @param checkOut    ISO date "YYYY-MM-DD"
 * @param bookingRate Negotiated nightly rate in BDT
 */
export async function addRoomToBooking(
  bookingRef:  string,
  roomNumber:  string,
  checkIn:     string,
  checkOut:    string,
  bookingRate: number,
): Promise<void> {
  // Step 1: resolve booking_ref → UUID
  const { data: bookingRow, error: bookingErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr || !bookingRow) {
    throw new Error(
      `[addRoomToBooking] Booking ${bookingRef} not found — ${bookingErr?.message ?? "no row"}`,
    );
  }

  // Step 2: resolve room_number → UUID + category
  const { data: roomRow, error: roomErr } = await supabase
    .from("rooms")
    .select("id, category")
    .eq("room_number", roomNumber)
    .maybeSingle();

  if (roomErr) {
    throw new Error(
      `[addRoomToBooking] Failed to look up room ${roomNumber} — ${roomErr.message}`,
    );
  }
  if (!roomRow) {
    throw new Error(
      `[addRoomToBooking] Room ${roomNumber} does not exist in the rooms catalog.`,
    );
  }

  // Step 3: compute nights — noon-anchored (calcNights convention), though
  // the RPC now DERIVES nights server-side and ignores this value entirely
  // (2026-09-05); kept for the 0-nights pre-flight error below.
  const nights = Math.max(
    0,
    Math.round(
      (new Date(`${checkOut}T12:00:00`).getTime() - new Date(`${checkIn}T12:00:00`).getTime()) / 86_400_000,
    ),
  );
  if (nights === 0) {
    throw new Error(
      `[addRoomToBooking] check_in (${checkIn}) and check_out (${checkOut}) produce 0 nights.`,
    );
  }

  // Step 4: call add_room_to_booking RPC
  // p_room_status is always 'confirmed' — new rooms start in confirmed state
  // regardless of the parent booking status.
  const { error: rpcErr } = await supabase.rpc("add_room_to_booking", {
    p_booking_id:     bookingRow.id,
    p_room_id:        roomRow.id,
    p_check_in_date:  checkIn,
    p_check_out_date: checkOut,
    p_nights:         nights,
    p_category:       roomRow.category,   // lowercase enum stored in DB ("deluxe", etc.)
    p_rate:           bookingRate,
    p_room_status:    "confirmed",
  });

  if (rpcErr) {
    console.error("[addRoomToBooking] RPC failed:");
    console.error("  bookingRef :", bookingRef);
    console.error("  roomNumber :", roomNumber);
    console.error("  message    :", rpcErr.message);
    console.error("  code       :", rpcErr.code);
    // The guard's rejection is user-facing ("Room X is unavailable … booking
    // BK-#### covers …") — surface it verbatim, no prefix (2026-09-05).
    if (rpcErr.message.startsWith("Room ")) throw new Error(rpcErr.message);
    throw new Error(
      `[addRoomToBooking] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

/**
 * Cancels one booking_rooms row (confirmed → cancelled) or marks it as an
 * early departure (checked_in → checked_out_early).
 *
 * Optionally creates a refund record if refundAmount is provided and > 0.
 *
 * @param bookingRoomId  booking_rooms.id UUID
 * @param status         'cancelled' | 'checked_out_early'
 * @param actualCheckOut ISO date — required when status = 'checked_out_early'
 * @param refundAmount   BDT amount to refund; null / undefined = no refund row
 * @param refundReason   Free-text reason for the refund record
 * @param refundCreatedBy auth.users UUID of the operator processing the refund
 * @returns { refundId: string | null }  — refund UUID if created, else null
 */
export async function cancelBookingRoom(
  bookingRoomId:       string,
  status:              "cancelled" | "checked_out_early",
  actualCheckOut?:     string,
  refundAmount?:       number | null,
  refundReason?:       string | null,
  refundCreatedBy?:    string | null,
  // Phase 8.6: atomic disbursement — omit or pass null for pending-refund path
  disbursementMethod?: PaymentMethod | null,
  disbursementNotes?:  string | null,
  disbursedBy?:        string | null,
): Promise<{ refundId: string | null }> {
  const { data, error: rpcErr } = await supabase.rpc("cancel_booking_room", {
    p_booking_room_id:    bookingRoomId,
    p_status:             status,
    p_actual_check_out:   actualCheckOut     ?? null,
    p_refund_amount:      refundAmount       ?? null,
    p_refund_reason:      refundReason       ?? null,
    p_refund_created_by:  refundCreatedBy    ?? null,
    p_disbursement_method: disbursementMethod ?? null,
    p_disbursement_notes:  disbursementNotes  ?? null,
    p_disbursed_by:        disbursedBy        ?? null,
  });

  if (rpcErr) {
    console.error("[cancelBookingRoom] RPC failed:");
    console.error("  bookingRoomId:", bookingRoomId);
    console.error("  status       :", status);
    console.error("  message      :", rpcErr.message);
    console.error("  code         :", rpcErr.code);
    throw new Error(
      `[cancelBookingRoom] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }

  // data is the UUID returned by the RPC (or null if no refund was created)
  return { refundId: (data as string | null) ?? null };
}

/**
 * Per-room NORMAL checkout (status → checked_out, or checked_out_early when the
 * actual date is before the scheduled date). Unlike cancelBookingRoom, this is
 * the on-time/late path: the checkout_booking_room RPC computes the early-nights
 * deduction server-side from check_out_date vs p_actual_checkout_date, so we only
 * pass the room id + the actual checkout date and leave the legacy deduction
 * params (p_early_nights_deducted / p_deduction_amount) at their RPC defaults.
 *
 * @param bookingRoomId       booking_rooms.id UUID
 * @param actualCheckoutDate  ISO date "YYYY-MM-DD" the guest actually left
 */
export async function checkoutBookingRoomNormal(
  bookingRoomId: string,
  actualCheckoutDate: string,
): Promise<void> {
  const { error: rpcErr } = await supabase.rpc("checkout_booking_room", {
    p_booking_room_id:      bookingRoomId,
    p_actual_checkout_date: actualCheckoutDate || null,
    // p_early_nights_deducted / p_deduction_amount: omitted — function computes server-side
  });

  if (rpcErr) {
    console.error("[checkoutBookingRoomNormal] RPC failed:");
    console.error("  bookingRoomId:", bookingRoomId);
    console.error("  actualCheckout:", actualCheckoutDate);
    console.error("  message      :", rpcErr.message);
    console.error("  code         :", rpcErr.code);
    // assert_checkout_allowed raises user-facing messages — surface clean.
    if (rpcErr.message.startsWith("Cannot check out")) throw new Error(rpcErr.message);
    throw new Error(
      `[checkoutBookingRoomNormal] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

/**
 * Extends a booking_rooms row's check_out_date to p_new_check_out.
 * The server-side RPC validates that the extension window is conflict-free
 * and that p_new_check_out > current check_out_date.
 *
 * @param bookingRoomId  booking_rooms.id UUID
 * @param newCheckOut    ISO date "YYYY-MM-DD" — must be after current check_out_date
 */
export async function extendBookingRoom(
  bookingRoomId: string,
  newCheckOut:   string,
): Promise<void> {
  const { error: rpcErr } = await supabase.rpc("extend_booking_room", {
    p_booking_room_id: bookingRoomId,
    p_new_check_out:   newCheckOut,
  });

  if (rpcErr) {
    console.error("[extendBookingRoom] RPC failed:");
    console.error("  bookingRoomId:", bookingRoomId);
    console.error("  newCheckOut  :", newCheckOut);
    console.error("  message      :", rpcErr.message);
    console.error("  code         :", rpcErr.code);
    throw new Error(
      `[extendBookingRoom] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

/**
 * Checks in a single booking_rooms row (confirmed → checked_in).
 * Sets the physical room to occupied and re-derives the parent booking status.
 *
 * Use case: multi-room bookings where rooms arrive on different days.
 * A room added mid-stay starts as 'confirmed'; this RPC checks it in
 * individually without touching the rest of the booking.
 *
 * Raises if the row is not in confirmed state — not idempotent by design;
 * double-fire is surfaced as an error rather than silently no-oping.
 *
 * @param bookingRoomId  booking_rooms.id UUID
 * @param forceFuture    Pass true to bypass the future-date guard (Phase 11 #10).
 *                       Defaults to false — early check-ins are blocked by default.
 */
export async function checkinBookingRoom(
  bookingRoomId: string,
  forceFuture:   boolean = false,
): Promise<void> {
  const { error: rpcErr } = await supabase.rpc("checkin_booking_room", {
    p_booking_room_id: bookingRoomId,
    p_force_future:    forceFuture,
  });

  if (rpcErr) {
    console.error("[checkinBookingRoom] RPC failed:");
    console.error("  bookingRoomId:", bookingRoomId);
    console.error("  forceFuture  :", forceFuture);
    console.error("  message      :", rpcErr.message);
    console.error("  code         :", rpcErr.code);
    throw new Error(
      `[checkinBookingRoom] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }

  if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));
}

// ─────────────────────────────────────────────────────────────
// Phase 7.6 — Bulk per-room check-in
// ─────────────────────────────────────────────────────────────

export type BulkCheckinFailure = {
  bookingRoomId: string;
  roomNumber:    string;
  reason:        string;
};

export type BulkCheckinResult = {
  success:   boolean;
  checkedIn: string[];
  failures:  BulkCheckinFailure[];
};

export async function bulkCheckinBookingRooms(
  bookingRoomIds: string[],
  forceFuture:    boolean = false,
): Promise<BulkCheckinResult> {
  const { data, error } = await supabase.rpc("bulk_checkin_booking_rooms", {
    p_booking_room_ids: bookingRoomIds,
    p_force_future:     forceFuture,
  });

  if (error) {
    console.error("[bulkCheckinBookingRooms] RPC failed:");
    console.error("  bookingRoomIds:", bookingRoomIds);
    console.error("  message       :", error.message);
    console.error("  code          :", error.code);
    throw new Error(
      `[bulkCheckinBookingRooms] ${error.message}` +
      (error.code ? ` (code: ${error.code})` : ""),
    );
  }

  if (typeof window !== "undefined") window.dispatchEvent(new Event("albatross:bookings-changed"));

  return {
    success:   data.success,
    checkedIn: data.checked_in ?? [],
    failures:  (data.failures ?? []).map(
      (f: { booking_room_id: string; room_number: string; reason: string }) => ({
        bookingRoomId: f.booking_room_id,
        roomNumber:    f.room_number,
        reason:        f.reason,
      }),
    ),
  };
}

// ─────────────────────────────────────────────────────────────
// PHASE 8.5 — Refund disbursement + whole-booking cancel
// ─────────────────────────────────────────────────────────────

/**
 * Fetch all refund records for a booking, newest first.
 * Used by the Timeline modal to display pending / disbursed / denied refunds.
 *
 * @param bookingRef  booking_ref string ("BK-1041")
 */
export async function listRefunds(
  bookingRef: string,
  client: SupabaseClient = supabase,
): Promise<Refund[]> {
  const { data: bookingRow, error: bookingErr } = await client
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr || !bookingRow) return [];

  const { data, error } = await client
    .from("refunds")
    .select("*")
    .eq("booking_id", bookingRow.id)
    .order("created_at", { ascending: false });

  if (error) throw new Error(`[listRefunds] ${error.message}`);

  return (data ?? []).map(row => ({
    id:                 row.id                  as string,
    bookingId:          row.booking_id          as string,
    bookingRoomId:      row.booking_room_id     as string | null,
    amount:             Number(row.amount),
    reason:             row.reason              as string | null,
    status:             row.status              as RefundStatus,
    createdAt:          row.created_at          as string,
    createdBy:          row.created_by          as string | null,
    disbursedAt:        row.disbursed_at        as string | null,
    disbursedBy:        row.disbursed_by        as string | null,
    disbursementMethod: row.disbursement_method as PaymentMethod | null,
    notes:              row.notes               as string | null,
  }));
}

/**
 * Fetch all payment transactions for a booking, newest first.
 * Includes both positive rows (guest payments) and negative rows
 * (refund disbursements).  Used by the Timeline modal Payment History section.
 *
 * @param bookingRef  booking_ref string ("BK-1041")
 */
export async function listPayments(bookingRef: string): Promise<Payment[]> {
  const { data: bookingRow, error: bookingErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr || !bookingRow) return [];

  const { data, error } = await supabase
    .from("payments")
    .select("id, booking_id, amount, method, recorded_by, notes, created_at")
    .eq("booking_id", bookingRow.id)
    .order("created_at", { ascending: false });

  if (error) throw new Error(`[listPayments] ${error.message}`);

  return (data ?? []).map(row => ({
    id:         row.id          as string,
    bookingId:  row.booking_id  as string,
    amount:     Number(row.amount),
    method:     row.method      as PaymentMethod,
    recordedBy: row.recorded_by as string | null,
    notes:      row.notes       ?? null,
    createdAt:  row.created_at  as string,
  }));
}

/**
 * Marks a pending refund as disbursed and inserts a negative payment row via
 * the disburse_refund RPC, causing trg_sync_paid_amount to decrement
 * bookings.paid_amount atomically.
 *
 * @param refundId    refunds.id UUID
 * @param method      Disbursement method (cash | bkash | nagad | bank_transfer | card)
 * @param disbursedBy auth.users UUID of the operator processing the disbursement
 * @param notes       Optional staff note (e.g. receipt number)
 */
export async function disburseRefund(
  refundId:    string,
  method:      PaymentMethod,
  disbursedBy: string,
  notes:       string | null = null,
): Promise<void> {
  const { error: rpcErr } = await supabase.rpc("disburse_refund", {
    p_refund_id:           refundId,
    p_disbursement_method: method,
    p_notes:               notes ?? null,
    p_disbursed_by:        disbursedBy,
  });

  if (rpcErr) {
    console.error("[disburseRefund] RPC failed:");
    console.error("  refundId:", refundId);
    console.error("  method  :", method);
    console.error("  message :", rpcErr.message);
    console.error("  code    :", rpcErr.code);
    throw new Error(
      `[disburseRefund] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

/**
 * Marks a pending refund as denied. No payment row is inserted; paid_amount
 * is unchanged. The denial reason is appended to the refund's notes field.
 *
 * @param refundId  refunds.id UUID
 * @param reason    Reason for denial (appended to notes)
 * @param deniedBy  auth.users UUID of the operator denying the refund
 */
export async function denyRefund(
  refundId: string,
  reason:   string,
  deniedBy: string,
): Promise<void> {
  const { error: rpcErr } = await supabase.rpc("deny_refund", {
    p_refund_id: refundId,
    p_reason:    reason,
    p_denied_by: deniedBy,
  });

  if (rpcErr) {
    console.error("[denyRefund] RPC failed:");
    console.error("  refundId:", refundId);
    console.error("  message :", rpcErr.message);
    console.error("  code    :", rpcErr.code);
    throw new Error(
      `[denyRefund] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

/**
 * Atomically cancels all confirmed rooms in a booking, frees physical rooms
 * to available, updates booking status to cancelled, and optionally creates
 * a pending refund record.
 *
 * Raises if any booking_rooms row is not in 'confirmed' state — mid-stay
 * bookings must use per-room cancel_booking_room instead.
 *
 * @param bookingRef        booking_ref string ("BK-1041")
 * @param refundAmount      BDT amount for the pending refund (optional)
 * @param refundReason      Free-text reason for the refund record (optional)
 * @param refundCreatedBy   auth.users UUID of the operator (optional)
 * @returns { refundId }    UUID of created refund row, or null
 */
export async function cancelBooking(
  bookingRef:          string,
  refundAmount?:       number | null,
  refundReason?:       string | null,
  refundCreatedBy?:    string | null,
  // Phase 8.6: atomic disbursement — omit or pass null for pending-refund path
  disbursementMethod?: PaymentMethod | null,
  disbursementNotes?:  string | null,
  disbursedBy?:        string | null,
): Promise<{ refundId: string | null }> {
  // Resolve booking_ref → UUID
  const { data: bookingRow, error: bookingErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr || !bookingRow) {
    throw new Error(`[cancelBooking] Booking ${bookingRef} not found`);
  }

  const { data, error: rpcErr } = await supabase.rpc("cancel_booking", {
    p_booking_id:          bookingRow.id,
    p_refund_amount:       refundAmount       ?? null,
    p_refund_reason:       refundReason       ?? null,
    p_refund_created_by:   refundCreatedBy    ?? null,
    p_disbursement_method: disbursementMethod ?? null,
    p_disbursement_notes:  disbursementNotes  ?? null,
    p_disbursed_by:        disbursedBy        ?? null,
  });

  if (rpcErr) {
    console.error("[cancelBooking] RPC failed:");
    console.error("  bookingRef:", bookingRef);
    console.error("  message   :", rpcErr.message);
    console.error("  code      :", rpcErr.code);
    throw new Error(
      `[cancelBooking] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }

  return { refundId: (data as string | null) ?? null };
}

/**
 * Marks a Confirmed booking as a no-show: flips the booking and its rooms to
 * 'no_show', frees the physical rooms, keeps any amount paid (deposit
 * forfeited), and waives the remaining balance. The guest never checked in.
 *
 * Raises if the booking is not in 'confirmed' state (mirrors the RPC guard).
 *
 * @param bookingRef  booking_ref string ("BK-1041")
 */
export async function markBookingNoShow(bookingRef: string): Promise<void> {
  // Resolve booking_ref -> UUID
  const { data: bookingRow, error: bookingErr } = await supabase
    .from("bookings")
    .select("id")
    .eq("booking_ref", bookingRef)
    .single();

  if (bookingErr || !bookingRow) {
    throw new Error(`[markBookingNoShow] Booking ${bookingRef} not found`);
  }

  const { error: rpcErr } = await supabase.rpc("mark_booking_no_show", {
    p_booking_id: bookingRow.id,
  });

  if (rpcErr) {
    console.error("[markBookingNoShow] RPC failed:");
    console.error("  bookingRef:", bookingRef);
    console.error("  message   :", rpcErr.message);
    console.error("  code      :", rpcErr.code);
    throw new Error(
      `[markBookingNoShow] ${rpcErr.message}` +
      (rpcErr.code ? ` (code: ${rpcErr.code})` : ""),
    );
  }
}

// ─────────────────────────────────────────────────────────────
// PAYMENT → BOOKING LOOKUP  (revenue report enrichment)
// ─────────────────────────────────────────────────────────────

/**
 * Given a set of payments.id values, return a map paymentId →
 * { bookingRef, method }. The revenue report uses this to enrich
 * booking-derived revenue rows (which carry only the payment id)
 * with their booking reference and payment method. One query, no N+1.
 */
/**
 * Batch-resolve the room numbers + booking_ref behind booking payments, for
 * display on Cashbook "Room revenue" rows. Keyed by payments.id.
 *
 * DATA PATH (deliberate): payments.id -> payments.booking_id ->
 * booking_rooms.booking_id -> rooms.room_number. NEVER via bookings.room_id —
 * that legacy column holds only the FIRST room, so a multi-room booking
 * (48 of 146 bookings) would silently render one room and look correct.
 *
 * One payment covers the whole booking, so a payment maps to N rooms.
 * Room numbers are sorted ascending (numeric-aware). Two batched queries
 * total — never call per row.
 */
export async function getRoomsForBookingPayments(
  paymentIds: string[],
): Promise<Map<string, { bookingRef: string; roomNumbers: string[] }>> {
  const out = new Map<string, { bookingRef: string; roomNumbers: string[] }>();
  const unique = [...new Set(paymentIds)].filter(Boolean);
  if (unique.length === 0) return out;

  // 1. payments -> booking_id + booking_ref (embedded relation may be array or object)
  const { data: pays, error: payErr } = await supabase
    .from("payments")
    .select("id, booking_id, bookings!booking_id ( booking_ref )")
    .in("id", unique);

  if (payErr) {
    console.error("[getRoomsForBookingPayments] payments fetch FAILED:", payErr.message, "| code:", payErr.code);
    throw new Error(`[getRoomsForBookingPayments] ${payErr.message}`);
  }

  type PayRow = {
    id: string;
    booking_id: string | null;
    bookings: { booking_ref: string } | { booking_ref: string }[] | null;
  };
  const payRows = (pays ?? []) as PayRow[];
  const bookingIds = [...new Set(payRows.map(r => r.booking_id).filter((b): b is string => !!b))];
  if (bookingIds.length === 0) return out;

  // 2. booking_rooms -> room_number for every involved booking, one query
  const { data: brs, error: brErr } = await supabase
    .from("booking_rooms")
    .select("booking_id, rooms ( room_number )")
    .in("booking_id", bookingIds);

  if (brErr) {
    console.error("[getRoomsForBookingPayments] booking_rooms fetch FAILED:", brErr.message, "| code:", brErr.code);
    throw new Error(`[getRoomsForBookingPayments] ${brErr.message}`);
  }

  type BrRow = {
    booking_id: string;
    rooms: { room_number: string } | { room_number: string }[] | null;
  };
  const roomsByBooking = new Map<string, string[]>();
  for (const r of (brs ?? []) as BrRow[]) {
    const roomNo = Array.isArray(r.rooms) ? r.rooms[0]?.room_number : r.rooms?.room_number;
    if (!roomNo) continue;
    const list = roomsByBooking.get(r.booking_id) ?? [];
    if (!list.includes(roomNo)) list.push(roomNo);
    roomsByBooking.set(r.booking_id, list);
  }
  for (const list of roomsByBooking.values()) {
    list.sort((a, b) => {
      const na = parseInt(a, 10), nb = parseInt(b, 10);
      if (!isNaN(na) && !isNaN(nb)) return na - nb;
      return a.localeCompare(b);
    });
  }

  for (const pr of payRows) {
    if (!pr.booking_id) continue;
    const ref = Array.isArray(pr.bookings) ? pr.bookings[0]?.booking_ref : pr.bookings?.booking_ref;
    out.set(pr.id, {
      bookingRef:  ref ?? "",
      roomNumbers: roomsByBooking.get(pr.booking_id) ?? [],
    });
  }
  return out;
}

/**
 * Batched READ for the MD Fund view: payment id → booking_ref + primary
 * guest name. One query; embedded relations may come back array OR
 * object (handled both). Display only — a miss just leaves the receipt
 * row without booking context.
 */
export async function getBookingGuestForPayments(
  paymentIds: string[],
): Promise<Map<string, { bookingRef: string; guestName: string }>> {
  const out = new Map<string, { bookingRef: string; guestName: string }>();
  const unique = [...new Set(paymentIds)].filter(Boolean);
  if (unique.length === 0) return out;

  const { data, error } = await supabase
    .from("payments")
    .select("id, bookings!booking_id ( booking_ref, guests ( name ) )")
    .in("id", unique);

  if (error) {
    console.error("[getBookingGuestForPayments] fetch FAILED:", error.message, "| code:", error.code);
    throw new Error(`[getBookingGuestForPayments] ${error.message}`);
  }

  type GuestEmbed   = { name: string | null } | { name: string | null }[] | null;
  type BookingEmbed = { booking_ref: string | null; guests: GuestEmbed } | { booking_ref: string | null; guests: GuestEmbed }[] | null;
  for (const row of (data ?? []) as { id: string; bookings: BookingEmbed }[]) {
    const booking = Array.isArray(row.bookings) ? row.bookings[0] : row.bookings;
    if (!booking) continue;
    const guest = Array.isArray(booking.guests) ? booking.guests[0] : booking.guests;
    out.set(row.id, {
      bookingRef: booking.booking_ref ?? "",
      guestName:  guest?.name ?? "",
    });
  }
  return out;
}

export async function getBookingPaymentMap(
  paymentIds: string[],
): Promise<Map<string, { bookingRef: string; method: PaymentMethod }>> {
  const result = new Map<string, { bookingRef: string; method: PaymentMethod }>();
  if (paymentIds.length === 0) return result;

  // Step 1 — payments → booking_id + method (flat select, no nested embed).
  // Chunked .in() (2026-11-03 cap incident): the caller's id list can exceed
  // 1,000 (Cashbook passes every visible transaction's payment id), which
  // both trips the row cap and risks URL-length limits.
  const rows: Array<{ id: string; method: string; booking_id: string | null }> = [];
  for (let i = 0; i < paymentIds.length; i += 500) {
    const { data: pays, error: payErr } = await supabase
      .from("payments")
      .select("id, method, booking_id")
      .in("id", paymentIds.slice(i, i + 500));
    if (payErr) {
      console.error("[getBookingPaymentMap] payments fetch FAILED:", payErr.message, "| code:", payErr.code);
      throw new Error(`[getBookingPaymentMap] ${payErr.message}`);
    }
    rows.push(...((pays ?? []) as Array<{ id: string; method: string; booking_id: string | null }>));
  }

  // Step 2 — booking_id → booking_ref
  const bookingIds = Array.from(new Set(rows.map((r) => r.booking_id).filter((x): x is string => !!x)));
  const refById = new Map<string, string>();
  if (bookingIds.length > 0) {
    const { data: bks, error: bkErr } = await supabase
      .from("bookings")
      .select("id, booking_ref")
      .in("id", bookingIds);

    if (bkErr) {
      console.error("[getBookingPaymentMap] bookings fetch FAILED:", bkErr.message, "| code:", bkErr.code);
      throw new Error(`[getBookingPaymentMap] ${bkErr.message}`);
    }
    for (const b of (bks ?? []) as Array<{ id: string; booking_ref: string }>) {
      refById.set(b.id, b.booking_ref);
    }
  }

  for (const r of rows) {
    const ref = r.booking_id ? refById.get(r.booking_id) : undefined;
    if (ref) result.set(r.id, { bookingRef: ref, method: r.method as PaymentMethod });
  }
  return result;
}

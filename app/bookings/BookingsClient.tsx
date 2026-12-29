"use client";

// app/bookings/BookingsClient.tsx
//
// Booking management with multi-guest support.
// Each booking has ONE primary/responsible guest plus an optional
// list of additional guests (name + nationality).
//
// Guest rules:
//   • Primary guest → stored as guestName / phone on the booking
//   • Total Guests  → totalGuests count on the booking
//   • Additional    → additionalGuests[] — one entry per extra named guest
//
// Room status sync (via HotelContext):
//   Confirmed  → Reserved
//   Checked In → Occupied
//   Checked Out→ Available
//   Cancelled  → Available

import { useState, useEffect, useMemo, Fragment } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useHotel } from "@/contexts/HotelContext";
import { useAuth } from "@/contexts/AuthContext";
import { getActiveEmployeesLite, type EmployeeLite } from "@/services/employeesService";
import {
  type BookingStatus,
  type BookingRoomStatus,
  type PaymentStatus,
  type PaymentMethod,
  type MockBooking as Booking,
  type MockRoom,
  type AdditionalGuest,
  type BookingDocument,
  type BookingRoom,
  type CreateBookingInput,
  HOTEL_POLICY,
  PAYMENT_METHODS,
  PAYMENT_METHOD_LABELS,
  formatPaymentMethod,
  displayEmail,
} from "@/lib/mockData";
import {
  DOCUMENT_TYPES,
  ALLOWED_EXTENSIONS_LABEL,
  ALLOWED_MIME_TYPES,
  getDocuments,
  uploadDocument,
  deleteDocument,
} from "@/services/documentsService";
import { type RoomCategory } from "@/services/roomCategoriesService";
import { getRatePeriods, findRatePeriod, type RatePeriod } from "@/services/ratePeriodsService";
import { supabase } from "@/lib/supabase";
import { calcTrueDue, derivePaymentStatus } from "@/lib/invoiceUtils";
import { activeRooms as representingRooms, primaryRoomLabel } from "@/lib/bookingRooms";
import { classifyBookingSearch, matchesIdentifier, matchesText, rankIdentifierMatches } from "@/lib/searchBookings";
import { findRoomConflict, bookingDatesOverlap, toISODate, ROOM_BLOCKING_STATUSES } from "@/lib/availability";
import { calcBookingLevelDeductions, earlyNights, localTodayISO, isoAtNoon } from "@/lib/checkoutUtils";
import ConfirmDialog from "@/components/ConfirmDialog";
import type { Refund } from "@/lib/mockData";
import * as bookingsService from "@/services/bookingsService";
import type { Payment, BulkCheckinFailure } from "@/services/bookingsService";

// ─────────────────────────────────────────────────────────────
// LOCAL TYPES
// ─────────────────────────────────────────────────────────────

/** A document staged in the Create Booking form — held locally until the
 *  booking_ref is available (after createBooking resolves). */
type PendingDoc = {
  id:       string;   // temp UUID for React key / updates
  docType:  string;
  file:     File | null;
  note:     string;
};

/** One room line in the Create Booking form. Keyed by a stable UUID so rows
 *  can be added/removed without index-shift issues in conflict maps. */
type RoomFormRow = {
  id:          string;   // crypto.randomUUID()
  room:        string;
  checkIn:     string;
  checkOut:    string;
  fixedRate:   string;   // auto-filled from room price; read-only display
  bookingRate: string;   // editable — lower than fixedRate for discounts
  blockId?:    string;   // undefined for single-room rows; shared UUID for block rows
};

/** UI-only grouping metadata for a room block (Phase 5.4).
 *  The DB still receives a flat RoomInput[] — blocks dissolve at submit time. */
type RoomBlock = {
  id:          string;   // crypto.randomUUID()
  category:    string;
  checkIn:     string;
  checkOut:    string;
  bookingRate: string;
  expanded:    boolean;  // collapsed by default
};

/** Per-category state inside the Add Block dialog. */
type BlockDialogSection = {
  expanded:    boolean;
  selected:    Set<string>;   // selected room numbers
  bookingRate: string;
  rateEdited:  boolean;       // suppresses auto-fill when user has manually set rate
};

/** Live state of the "Add Room Block" dialog. null = dialog closed.
 *  bookingContextRef is defined when opened from a booking drawer (add-to-existing mode);
 *  undefined means new-booking mode (rooms pushed to form.rooms[]). */
type BlockDialogData = {
  checkIn:  string;
  checkOut: string;
  sections: Record<string, BlockDialogSection>;   // keyed by category
  bookingContextRef?:      string;   // "BK-1041" → add-to-existing mode; undefined → new-booking mode
  bookingPrimaryCheckIn?:  string;   // ISO seed from booking's first room (add-to-existing only)
  bookingPrimaryCheckOut?: string;   // ISO seed from booking's first room (add-to-existing only)
};

/** State for the Cancel Room modal. null = modal closed. */
type CancelRoomModalState = {
  bookingRoomId:     string;
  bookingRef:        string;
  roomNumber:        string;
  currentStatus:     BookingRoomStatus;   // "Confirmed" or "Checked In"
  paidAmount:        number;
  scheduledCheckOut: string;   // ISO – for checked_out_early deduction preview
  bookingRate:       number;
  nights:            number;   // booking_rooms.nights — needed for cancelled-path total guard
  // Form
  actualCheckOut:      string;         // ISO date input (checked_out_early only)
  refundAmount:        string;         // string; read-only display in overpayment branch
  refundReason:        string;
  disbursementMethod:  PaymentMethod | "";
  disbursementNotes:   string;
  submitting:          boolean;
  error:               string | null;
};

/** State for the Extend Room modal. null = modal closed. */
type ExtendRoomModalState = {
  bookingRoomId:   string;
  bookingRef:      string;
  roomNumber:      string;
  roomId:          string;    // used for local conflict preview
  currentCheckOut: string;    // ISO
  bookingRate:     number;
  nights:          number;    // current nights (for preview)
  // Form
  newCheckOut:     string;    // ISO date input
  submitting:      boolean;
  error:           string | null;
};

type BulkCheckinModalState = {
  open:         boolean;
  bookingId:    string | null;
  roomIds:      string[];
  forceFuture:  boolean;
  status:       "idle" | "submitting" | "soft-failure" | "hard-error";
  failures:     BulkCheckinFailure[];
  errorMessage: string | null;
};

/** State for the whole-booking Cancel Booking modal. null = closed. */
type CancelBookingModalState = {
  bookingRef:   string;
  guestName:    string;
  rooms:        BookingRoom[];
  totalAmount:  number;
  paidAmount:   number;
  extrasTotal:        number;          // sum of extra charges — new total after cancel
  refundAmount:       string;          // string; read-only display in overpayment branch
  refundReason:       string;
  disbursementMethod: PaymentMethod | "";
  disbursementNotes:  string;
  submitting:         boolean;
  error:              string | null;
};

/** State for the Mark Disbursed sub-modal (opened from Timeline). null = closed. */
type DisburseModalState = {
  refundId:   string;
  bookingRef: string;
  amount:     number;            // read-only display
  method:     PaymentMethod | "";
  notes:      string;
  submitting: boolean;
  error:      string | null;
};

/** State for the Deny Refund sub-modal (opened from Timeline). null = closed. */
type DenyModalState = {
  refundId:   string;
  bookingRef: string;
  amount:     number;            // read-only display
  reason:     string;
  submitting: boolean;
  error:      string | null;
};

type FormData = {
  guest:            string;
  phone:            string;
  email:            string;
  status:           BookingStatus;
  totalGuests:      number;
  additionalGuests: AdditionalGuest[];
  amountPaid:       string;   // deposit/payment collected at booking time
  rooms:            RoomFormRow[];
  /** employees.id for sales credit ("" = unassigned). Preselects the
   *  signed-in user's employee row; any staff may pick another. */
  bookedByEmployeeId: string;
};

/** Flat errors for booking-level fields + per-row errors keyed by RoomFormRow.id. */
type FormErrors = {
  guest?: string;
  email?: string;
  rooms?: Record<string, { room?: string; checkIn?: string; checkOut?: string; bookingRate?: string; }>;
};

/** One room row in the Edit Booking modal — mirrors one booking_rooms DB row. */
type EditRoomRow = {
  id:           string;           // booking_rooms.id UUID — used to UPDATE the specific row
  room:         string;           // current room number (editable when !locked)
  originalRoom: string;           // room number at prefill — used for diff detection
  checkIn:      string;           // YYYY-MM-DD
  checkOut:     string;           // YYYY-MM-DD
  fixedRate:    string;           // published rate (from rooms catalog; display only)
  bookingRate:  string;           // negotiated rate (editable when !locked)
  status:       BookingRoomStatus;
  locked:       boolean;          // true when status !== 'confirmed' — inputs disabled
};

/** Form state for the Edit Booking modal. All number inputs stored as strings. */
type EditFormData = {
  guestName:        string;
  phone:            string;
  email:            string;
  totalGuests:      number;
  additionalGuests: AdditionalGuest[];
  rooms:            EditRoomRow[];
  amountPaid:       string;   // display-only — not sent to service
};

/** Validation errors for the Edit Booking modal.
 *  Per-room errors are keyed by booking_rooms.id (EditRoomRow.id). */
type EditFormErrors = {
  guestName?: string;
  email?:     string;
  _form?:     string;   // booking-level error (e.g. partial-paid guard)
  rooms?:     Record<string, {
    room?:        string;
    checkIn?:     string;
    checkOut?:    string;
    bookingRate?: string;
  }>;
};

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
/** Latest checkout among a booking's still-BLOCKING rows — the honest
 *  default span end for "add a room to this booking" (2026-09-05, BK-1644).
 *  Falls back to rooms[0] for fully-completed edge cases. */
function latestBlockingCheckout(b: Booking): string {
  let latest = "";
  for (const r of b.rooms) {
    if (!ROOM_BLOCKING_STATUSES.has(r.status)) continue;
    if ((r.checkOutISO ?? "") > latest) latest = r.checkOutISO ?? "";
  }
  return latest || (b.rooms[0]?.checkOutISO ?? "");
}

function calcNights(checkIn: string, checkOut: string): number {
  // Normalise to ISO first (tolerates display-format strings), then anchor
  // BOTH operands at noon per CLAUDE.md's date rule. The previous bare
  // new Date(str) parse mixed UTC-midnight (ISO) with LOCAL-midnight
  // (display format): in Dhaka (+6) one display-format operand shrank a
  // 3-day span to 2.75 days and floor() ate a night — BK-1400 was stored
  // with nights=2 for a 16→19 stay and billed one night short.
  const inISO  = toISODate(checkIn);
  const outISO = toISODate(checkOut);
  if (!inISO || !outISO) return 0;
  return Math.max(0, Math.floor(
    (new Date(`${outISO}T12:00:00`).getTime() - new Date(`${inISO}T12:00:00`).getTime()) / 86_400_000
  ));
}

/** Convenience wrapper — number of nights for a RoomFormRow. */
function rowNights(r: RoomFormRow): number {
  return calcNights(r.checkIn, r.checkOut);
}

/**
 * Derives the two display strings for the Room cell in the bookings table.
 *
 * - 1 room : "Room 204" / "Suite"  (unchanged; not clickable)
 * - 2+ rooms: "3 rooms"  / "3 × Suite" or "Mixed (3)"  (clickable — opens popover)
 */
function roomCellDisplay(
  bRooms: BookingRoom[],
  catDisplay: (c: string) => string,
): { top: string; sub: string; multi: boolean } {
  // BK-2077 — summarize the REPRESENTING rooms only (active, else
  // non-cancelled historical), never raw rows: a cancelled rows[0] put a
  // phantom room on the card while dues/dates were correct.
  const act = representingRooms(bRooms);
  const n = act.length;
  if (n === 0) return { top: bRooms.length > 0 ? "Cancelled" : "—", sub: "", multi: false };
  if (n === 1) return { top: `Room ${act[0].roomNumber}`, sub: catDisplay(act[0].roomCategory), multi: false };
  const cats = [...new Set(act.map(r => r.roomCategory))];
  const sub  = cats.length === 1 ? `${n} × ${catDisplay(cats[0])}` : `Mixed (${n})`;
  return { top: `${n} rooms`, sub, multi: true };
}

function formatDate(iso: string): string {
  if (!iso) return "";
  return new Date(iso + "T00:00:00").toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric",
  });
}

function initials(name: string): string {
  return name.trim().split(/\s+/).map(n => n[0]).join("").slice(0, 2).toUpperCase();
}

const AVATAR_COLORS = [
  "bg-violet-100 text-violet-700", "bg-blue-100 text-blue-700",
  "bg-emerald-100 text-emerald-700", "bg-rose-100 text-rose-700",
  "bg-amber-100 text-amber-700", "bg-teal-100 text-teal-700",
  "bg-indigo-100 text-indigo-700", "bg-pink-100 text-pink-700",
];
function avatarColor(name: string): string {
  return AVATAR_COLORS[(name.charCodeAt(0) || 0) % AVATAR_COLORS.length];
}

function statusBadge(s: BookingStatus): string {
  const m: Record<BookingStatus, string> = {
    "Confirmed":   "bg-blue-50 text-blue-700 ring-1 ring-blue-200",
    "Checked In":  "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
    "Checked Out": "bg-slate-100 text-slate-500 ring-1 ring-slate-200",
    "Cancelled":   "bg-red-50 text-red-600 ring-1 ring-red-200",
    "No Show":     "bg-orange-50 text-orange-700 ring-1 ring-orange-200",
  };
  return m[s];
}

function paymentBadge(p: PaymentStatus): string {
  const m: Record<PaymentStatus, string> = {
    Paid:      "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200",
    Partial:   "bg-blue-50    text-blue-700    ring-1 ring-blue-200",
    Unpaid:    "bg-red-50     text-red-600     ring-1 ring-red-200",
    Cancelled: "bg-slate-100  text-slate-500   ring-1 ring-slate-200",
  };
  return m[p];
}
function paymentDot(p: PaymentStatus): string {
  const m: Record<PaymentStatus, string> = {
    Paid: "bg-emerald-500", Partial: "bg-blue-500", Unpaid: "bg-red-400", Cancelled: "bg-slate-400",
  };
  return m[p];
}
function paymentText(p: PaymentStatus): string {
  const m: Record<PaymentStatus, string> = {
    Paid: "text-emerald-600", Partial: "text-blue-600", Unpaid: "text-red-500", Cancelled: "text-slate-400",
  };
  return m[p];
}

/**
 * Formats an ISO 8601 timestamp for human display.
 * e.g. "2026-04-22T14:30:00.000Z" → "Apr 22, 2026, 2:30 PM"
 */
function formatTimestamp(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric",
    hour: "numeric", minute: "2-digit", hour12: true,
  });
}

const TODAY = new Date().toISOString().split("T")[0];

/** Extra charge type options shown in the checkout confirmation modal. */
const CHARGE_TYPES = [
  "Room damage", "Mini-bar", "Laundry", "Extra bed",
  "Late checkout", "Missing item", "Restaurant/Food", "Transport", "Other",
] as const;

/** Formats an extra charge type + note into a storable string. */
function formatChargeReason(type: string, note: string): string | null {
  if (!type) return null;
  return note.trim() ? `${type} - ${note.trim()}` : type;
}

/** Short date: "2026-04-22" → "Apr 22" */
function formatDateShort(iso: string): string {
  if (!iso) return "";
  return new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", {
    month: "short", day: "numeric",
  });
}

/** Abbreviated day name: "2026-04-22" → "Wed" */
function dayName(iso: string): string {
  if (!iso) return "";
  return new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { weekday: "short" });
}

// ─────────────────────────────────────────────────────────────
// CHECKOUT TIMING HELPERS
// ─────────────────────────────────────────────────────────────

type CheckoutTiming = {
  scheduledAt:      Date;    // checkout date at 11:59 AM
  graceDeadlineAt:  Date;    // scheduledAt + 30 min (12:29 PM)
  actualAt:         Date;    // when modal was opened
  minutesDiff:      number;  // actual − scheduled (positive = late, negative = early)
  minutesPastGrace: number;  // actual − grace deadline (positive = truly late past grace)
  status:           "early" | "on_time" | "late";
};

/**
 * Calculates checkout timing status given the booking's checkout display date
 * ("Apr 25, 2026") and the actual checkout moment (when modal was opened).
 *
 *   Before 11:59 AM              → "early"
 *   11:59 AM – 12:29 PM (grace)  → "on_time"
 *   After 12:29 PM               → "late"
 */
function calcCheckoutTiming(checkOutDisplay: string, actualAt: Date): CheckoutTiming {
  const base = new Date(`${checkOutDisplay} 12:00:00`);   // parse local date
  const scheduledAt = new Date(base);
  scheduledAt.setHours(HOTEL_POLICY.checkoutHour, HOTEL_POLICY.checkoutMinute, 0, 0);
  const graceDeadlineAt = new Date(scheduledAt.getTime() + HOTEL_POLICY.graceMinutes * 60_000);
  const minutesDiff      = Math.round((actualAt.getTime() - scheduledAt.getTime())    / 60_000);
  const minutesPastGrace = Math.round((actualAt.getTime() - graceDeadlineAt.getTime()) / 60_000);
  let status: CheckoutTiming["status"];
  if      (minutesDiff <= 0)        status = "early";
  else if (minutesPastGrace <= 0)   status = "on_time";
  else                              status = "late";
  return { scheduledAt, graceDeadlineAt, actualAt, minutesDiff, minutesPastGrace, status };
}

/** Format a Date to "2:30 PM" */
function fmtTime(d: Date): string {
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
}

/** Format a Date to "Apr 22, 2026" */
function fmtShortDate(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

/**
 * Computes early-checkout billing deduction.
 * Calendar-date comparison only — wall-clock time is irrelevant.
 *
 *   earlyDays     = max(0, plannedCheckoutDate − actualCheckoutDate)  whole days
 *   earlyAmt      = earlyDays × bookingRate  (falls back to totalAmount / nights)
 *   actualDateISO = YYYY-MM-DD string for DB persistence
 */
function calcEarlyDeduction(
  checkOut:    string,              // display format "Apr 29, 2026"
  bookingRate: number | undefined,
  totalAmount: number,
  nights:      number,
  actualAt:    Date,
): { earlyDays: number; earlyAmt: number; actualDateISO: string } {
  const actualMidnight = new Date(actualAt);
  actualMidnight.setHours(0, 0, 0, 0);

  // Noon anchor (CLAUDE.md date rule); setHours below still normalises
  // both sides to local midnight for the whole-day diff.
  const plannedMidnight = new Date(`${checkOut} 12:00:00`);
  plannedMidnight.setHours(0, 0, 0, 0);

  const earlyDays = Math.max(0, Math.round(
    (plannedMidnight.getTime() - actualMidnight.getTime()) / 86_400_000
  ));

  const rate = (bookingRate && bookingRate > 0)
    ? bookingRate
    : nights > 0 ? totalAmount / nights : 0;

  const earlyAmt = earlyDays * rate;

  const y = actualAt.getFullYear();
  const m = String(actualAt.getMonth() + 1).padStart(2, "0");
  const d = String(actualAt.getDate()).padStart(2, "0");
  const actualDateISO = `${y}-${m}-${d}`;

  return { earlyDays, earlyAmt, actualDateISO };
}

const PAGE_SIZE = 20;

/** Returns an ISO date string (YYYY-MM-DD) offset by `days` from today. */
function dateOffsetISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Creates a blank room row with a fresh UUID. */
function makeEmptyRoomRow(): RoomFormRow {
  return { id: crypto.randomUUID(), room: "", checkIn: "", checkOut: "", fixedRate: "", bookingRate: "" };
}

const EMPTY_FORM: FormData = {
  guest: "", phone: "", email: "",
  status: "Confirmed", totalGuests: 1, additionalGuests: [],
  amountPaid: "0",
  rooms: [makeEmptyRoomRow()],
  bookedByEmployeeId: "",
};

const EMPTY_EDIT_FORM: EditFormData = {
  guestName: "", phone: "", email: "",
  totalGuests: 1, additionalGuests: [],
  rooms: [], amountPaid: "0",
};

// ─────────────────────────────────────────────────────────────
// DOUBLE-BOOKING HELPERS
// ─────────────────────────────────────────────────────────────

/**
 * Find all hotel rooms of a given category that are available for the
 * specified date window — i.e., not conflicting with any existing booking
 * AND not already used by another row in the current form.
 *
 * @param excludeBlockId  When re-allocating a block, pass its id so that its
 *                        own rows are not treated as "already taken".
 */
function findAvailableRoomsForCategory(
  hotelRooms:    MockRoom[],
  bookings:      Booking[],
  formRooms:     RoomFormRow[],
  category:      string,
  checkIn:       string,
  checkOut:      string,
  excludeBlockId?: string,
): MockRoom[] {
  if (!category || !checkIn || !checkOut) return [];
  // Rooms occupied by current form rows (excluding the target block's own rows)
  const formTaken = new Set(
    formRooms
      .filter(r => r.blockId !== excludeBlockId && bookingDatesOverlap(r.checkIn, r.checkOut, checkIn, checkOut))
      .map(r => r.room.trim())
      .filter(Boolean)
  );
  return hotelRooms
    .filter(rm => rm.category === category)
    .filter(rm => !formTaken.has(rm.roomNumber))
    .filter(rm => !findRoomConflict(bookings, rm.roomNumber, checkIn, checkOut))
    .sort((a, b) => a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
}

/** Returns the category's current price (from room_categories) as the default block rate. */
function defaultRateForCategory(categories: RoomCategory[], cat: string): string {
  const price = getCategoryPrice(cat.toLowerCase(), categories);
  return price > 0 ? String(price) : "";
}

// Next workflow action per booking status
type ActionDef = { label: string; next: BookingStatus; style: string } | null;
function nextAction(status: BookingStatus): ActionDef {
  if (status === "Confirmed")  return { label: "Check In",  next: "Checked In",  style: "bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100" };
  if (status === "Checked In") return { label: "Check Out", next: "Checked Out", style: "bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100" };
  return null;
}

/** Returns true if the booking's check-in date is today or in the past. */
function canCheckInToday(checkInISO: string | undefined): boolean {
  if (!checkInISO) return true;   // no ISO date → don't block (safe fallback)
  // Dhaka-local (BK-2118 pass): the old UTC comparison wrongly BLOCKED
  // legitimate check-ins between midnight and 6 AM Dhaka.
  return checkInISO <= localTodayISO();
}

/** Get price for a room category from the categories list. Returns 0 if not found. */
function getCategoryPrice(categorySlug: string, categories: RoomCategory[]): number {
  const cat = categories.find(c => c.slug === categorySlug);
  return cat?.price ?? 0;
}

// ─────────────────────────────────────────────────────────────
// CATEGORY MINIMUM RATE (floor price)
// ─────────────────────────────────────────────────────────────

/** One room whose entered rate is below its category's minimum. */
type FloorViolation = {
  rowId:        string;
  roomNumber:   string;
  categoryName: string;
  rate:         number;
  minRate:      number;
};

/**
 * Resolve a category's floor by slug. null when the category is unknown or has
 * no minimum set (minRate === null means "no floor", the default).
 */
function resolveFloorBySlug(
  slug: string,
  cats: RoomCategory[],
): { minRate: number; categoryName: string } | null {
  // Normalize BOTH sides: slugs created via the app are canonical lowercase,
  // but rows hand-inserted through the SQL editor bypass slugifyCategory and
  // may carry stray case/whitespace. A floor must never be missed over that.
  const want = slug.trim().toLowerCase();
  if (!want) return null;
  const cat = cats.find(c => c.slug.trim().toLowerCase() === want);
  if (!cat || cat.minRate == null) return null;
  return { minRate: cat.minRate, categoryName: cat.name };
}

/**
 * Resolve a room's category floor by room number (room → category slug → floor).
 * Single resolution chain shared by the submit guards AND the rate-input hints,
 * so display and enforcement can't drift. null when the room is unknown or its
 * category has no floor. (Quiet wrapper — render-path hints must not log.)
 */
function resolveCategoryFloor(
  roomNumber: string,
  roomCatalog: MockRoom[],
  cats: RoomCategory[],
): { minRate: number; categoryName: string } | null {
  if (!roomNumber) return null;
  const info = roomCatalog.find(x => x.roomNumber === roomNumber);
  return resolveFloorBySlug(info?.category?.toLowerCase() ?? "", cats);
}

/**
 * Shared floor rule used by BOTH the create and the edit path so the two can't
 * drift. Each caller resolves its own rate first — using whatever fallback its
 * own save payload uses — so the check always matches what will be written.
 * Rows with an unknown room, or whose category has no minRate, are skipped.
 */
function findFloorViolations(
  entries: { rowId: string; roomNumber: string; rate: number }[],
  roomCatalog: MockRoom[],
  cats: RoomCategory[],
): FloorViolation[] {
  const out: FloorViolation[] = [];
  for (const en of entries) {
    const floor = resolveCategoryFloor(en.roomNumber, roomCatalog, cats);
    if (!floor) continue;
    if (en.rate < floor.minRate) {
      out.push({
        rowId:        en.rowId,
        roomNumber:   en.roomNumber,
        categoryName: floor.categoryName,
        rate:         en.rate,
        minRate:      floor.minRate,
      });
    }
  }
  return out;
}

/**
 * Pill badge rendered under a rate input when the room's category has a floor.
 * Always visible: amber "MINIMUM ৳X" while compliant, escalating to a red
 * "BELOW MINIMUM ৳X" once the effective rate drops under the floor — purely
 * informational, the submit guard is the enforcement point. Renders nothing
 * when there is no floor, so unfloored categories look exactly as before.
 */
function FloorHint({ floor, rate }: {
  floor: { minRate: number; categoryName: string } | null;
  rate:  number;
}) {
  if (!floor) return null;
  const below = !isNaN(rate) && rate < floor.minRate;
  return (
    <span
      style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
      className={`mt-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-bold uppercase tracking-wide ${
        below
          ? "text-rose-700 bg-rose-50 border border-rose-400"
          : "text-amber-800 bg-amber-50 border border-amber-300"
      }`}
    >
      {/* warning triangle — currentColor so it follows the amber/red text */}
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-3 h-3 flex-shrink-0">
        <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
        <line x1="12" y1="9" x2="12" y2="13"/>
        <line x1="12" y1="17" x2="12.01" y2="17"/>
      </svg>
      {below ? `Below minimum ৳${floor.minRate.toLocaleString()}` : `Minimum ৳${floor.minRate.toLocaleString()}`}
    </span>
  );
}

/** Short inline message under the offending rate input. The full, actionable
 *  summary lives in the form-level banner (floorBannerMessage) next to the
 *  submit button — where the user actually clicked. */
function floorErrorMessage(v: FloorViolation): string {
  return `Below the ৳${v.minRate.toLocaleString()} minimum for ${v.categoryName}.`;
}

/** Form-level banner listing EVERY violating room, rendered near the action
 *  buttons so the block is visible at the click point. verb: "book" | "save". */
function floorBannerMessage(vs: FloorViolation[], verb: "book" | "save"): string {
  const lines = vs.map(v =>
    `Room ${v.roomNumber} rate ৳${v.rate.toLocaleString()} is below the ` +
    `৳${v.minRate.toLocaleString()} minimum for ${v.categoryName}.`
  ).join(" ");
  return `Cannot ${verb}: ${lines} Raise the rate to continue, or ask an admin to override.`;
}

/** Scroll the first violating rate input into view and focus it, so a blocked
 *  submit takes the user straight to the problem field. */
function focusRateInput(idPrefix: string, rowId: string) {
  const el = document.getElementById(`${idPrefix}${rowId}`);
  if (!el) return;
  el.scrollIntoView({ behavior: "smooth", block: "center" });
  (el as HTMLInputElement).focus({ preventScroll: true });
}

/** Confirm-dialog title for the admin warn-and-allow prompt. */
function floorConfirmTitle(vs: FloorViolation[]): string {
  return vs.length === 1 ? "Rate below minimum" : `${vs.length} rates below minimum`;
}

/** Confirm-dialog body listing every violating room. */
function floorConfirmDetail(vs: FloorViolation[]): string {
  return vs
    .map(v => `Rate ৳${v.rate.toLocaleString()} for Room ${v.roomNumber} is below the ৳${v.minRate.toLocaleString()} minimum.`)
    .join(" ");
}

function calcDiscount(published: number, rate: number, nights: number) {
  const perNight = published > 0 && rate < published ? published - rate : 0;
  const pct = published > 0 && perNight > 0 ? Math.round((perNight / published) * 100) : 0;
  return { perNight, pct, totalSaving: perNight * Math.max(0, nights) };
}

// ─────────────────────────────────────────────────────────────
// ROLE SIMULATION
// ─────────────────────────────────────────────────────────────
// COMPONENT
// ─────────────────────────────────────────────────────────────
interface Props {
  initialRoom: string | null;
  /** Initial search text (?q=) — used by Employee Sales drill-down links. */
  initialSearch?: string | null;
}

export default function BookingsClient({ initialRoom, initialSearch = null }: Props) {
  // ── Read ?room= param for auto-highlight (when clicking RoomBoard)
  const searchParams = useSearchParams();
  const roomParam = searchParams.get("room");
  const [hasAutoScrolled, setHasAutoScrolled] = useState(false);

  // ── Shared context ─────────────────────────────────────────
  const {
    rooms, bookings, nextBookingId, categories, refreshCategories,
    createBooking, changeBookingStatus,
    checkoutNormal, checkoutWithOverride, recordPayment,
    updateBooking,
    addRoomToBooking:    ctxAddRoomToBooking,
    cancelBookingRoom:   ctxCancelBookingRoom,
    checkoutBookingRoom: ctxCheckoutBookingRoom,
    extendBookingRoom:   ctxExtendBookingRoom,
    checkinBookingRoom:       ctxCheckinBookingRoom,
    bulkCheckinBookingRooms:  ctxBulkCheckinBookingRooms,
    disburseRefund:           ctxDisburseRefund,
    denyRefund:          ctxDenyRefund,
    cancelBooking:       ctxCancelBooking,
  } = useHotel();

  // Real role from authenticated session
  const { user, role } = useAuth();
  const isAdmin = role === "admin";

  // ── Booked By dropdown data (Employee Sales attribution) ─────
  // Active employees, loaded once per mount; lightweight select (no photos).
  const [activeEmployees, setActiveEmployees] = useState<EmployeeLite[]>([]);
  useEffect(() => {
    let cancelled = false;
    getActiveEmployeesLite()
      .then(list => { if (!cancelled) setActiveEmployees(list); })
      .catch(err => console.warn("[BookingsClient] active-employee list failed (Booked By dropdown empty):", err instanceof Error ? err.message : err));
    return () => { cancelled = true; };
  }, []);

  // Room categories come from the session-level cache in HotelContext —
  // loaded once at sign-in, no per-mount refetch here.

  // slug → display name map: rooms store the slug ("deluxe"); the category's
  // editable display name ("Couple Delux Suit") lives in room_categories.name.
  const catNameMap = useMemo(
    () => new Map(categories.map(c => [c.slug, c.name])),
    [categories]
  );
  /** Display name for a room category value (slug or capitalised slug). */
  const catDisplay = (cat: string) => catNameMap.get(cat.toLowerCase()) ?? cat;

  // ── Local UI state ─────────────────────────────────────────
  const [formOpen,     setFormOpen]     = useState<boolean>(!!initialRoom);
  const [form,         setForm]         = useState<FormData>({
    ...EMPTY_FORM,
    rooms: [{ ...makeEmptyRoomRow(), room: initialRoom ?? "", checkIn: initialRoom ? localTodayISO() : "" }],
  });
  const [errors,       setErrors]       = useState<FormErrors>({});

  // Preselect Booked By = the signed-in user's own employee row whenever the
  // New Booking form is open and the field is still empty. Only fills a blank
  // value, so an explicit pick (another employee, or Unassigned after a pick)
  // is never overwritten; re-runs when the employee list finishes loading.
  useEffect(() => {
    if (!formOpen || !user?.id) return;
    setForm(prev => {
      if (prev.bookedByEmployeeId) return prev;
      const mine = activeEmployees.find(e => e.authUserId === user.id);
      return mine ? { ...prev, bookedByEmployeeId: mine.id } : prev;
    });
  }, [formOpen, activeEmployees, user?.id]);

  const [successMsg,   setSuccessMsg]   = useState<string>("");
  const [activeFilter, setActiveFilter] = useState<string>("All");
  const [searchQuery,  setSearchQuery]  = useState<string>(initialSearch ?? "");
  const [currentPage,  setCurrentPage]  = useState<number>(1);
  const [dateFrom,        setDateFrom]        = useState<string>(() => dateOffsetISO(-7));
  const [dateTo,          setDateTo]          = useState<string>(() => dateOffsetISO(30));
  const [dateFilterActive, setDateFilterActive] = useState<boolean>(true);

  // Guests-field drafts (2026-08-26): string-while-editing so the field can
  // be CLEARED — the old eager `Math.max(1, parseInt(v) || 1)` on change
  // snapped empty input straight back to "1", making retyping a fight.
  // null = not editing (render the committed number); commit + clamp
  // (integer, min 1; empty restores 1) happens on blur and on submit paths.
  // "⋯" action-menu open state — one menu at a time, keyed by booking id.
  // FINAL FORM (2026-09-06, user-chosen after seeing both alternatives live):
  // primary pills visible, secondaries in this menu. Closed by outside
  // click, Escape, or use.
  const [actionMenuFor, setActionMenuFor] = useState<string | null>(null);
  useEffect(() => {
    if (!actionMenuFor) return;
    const close = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest("[data-action-menu]")) setActionMenuFor(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setActionMenuFor(null); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", onKey); };
  }, [actionMenuFor]);

  const [guestsDraft,     setGuestsDraft]     = useState<string | null>(null);
  const [editGuestsDraft, setEditGuestsDraft] = useState<string | null>(null);

  // ── Payment modal state ─────────────────────────────────────
  // payModal holds the booking being paid against; null = modal closed.
  const [payModal,     setPayModal]     = useState<Booking | null>(null);
  const [payAmount,    setPayAmount]    = useState<string>("");
  const [payError,     setPayError]     = useState<string>("");

  // ── Checkout confirmation modal state ──────────────────────
  const [checkoutConfirm, setCheckoutConfirm] = useState<Booking | null>(null);

  // Generic confirm dialog (check-in / check-out gates).
  const [confirm, setConfirm] = useState<
    { title: string; message: string; confirmLabel: string; tone: "normal" | "warning" | "danger"; onConfirm: () => void | Promise<void> } | null
  >(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  // Extra charge fields
  const [chargeType,   setChargeType]   = useState<string>("");
  const [chargeAmount, setChargeAmount] = useState<string>("");
  const [chargeNote,   setChargeNote]   = useState<string>("");
  const [chargeError,  setChargeError]  = useState<string>("");
  // In-modal payment
  const [showModalPay,   setShowModalPay]   = useState<boolean>(false);
  const [modalPayAmt,    setModalPayAmt]    = useState<string>("");
  const [modalPayError,  setModalPayError]  = useState<string>("");
  // Override
  const [overrideReason, setOverrideReason] = useState<string>("");
  const [overrideError,  setOverrideError]  = useState<string>("");
  // More Discount (ad-hoc checkout discount)
  const [moreDiscountAmt,    setMoreDiscountAmt]    = useState<string>("");
  const [moreDiscountReason, setMoreDiscountReason] = useState<string>("");
  const [discountError,      setDiscountError]      = useState<string>("");
  // BK-1820 fix 3 — "charge the unused night(s)" toggle (waives the
  // early-departure deduction by charging it back as an extra charge).
  const [waiveDeduction, setWaiveDeduction] = useState<boolean>(false);
  const [waiveReason,    setWaiveReason]    = useState<string>("");
  const [waiveError,     setWaiveError]     = useState<string>("");
  // Disclosure state — charge/discount fields are hidden behind quiet
  // buttons so Add Payment stays the obvious path. Staff typing a payment
  // amount into the always-visible discount field is the likely cause of
  // nine full-total write-offs (৳33,900). Collapsing CLEARS the fields, so
  // a hidden value can never be submitted.
  const [showChargeSection,   setShowChargeSection]   = useState<boolean>(false);
  const [showDiscountSection, setShowDiscountSection] = useState<boolean>(false);

  const [bookingPayMethod,  setBookingPayMethod]  = useState<PaymentMethod>("cash");

  // ── Resend confirmation SMS (manual, per booking row) ──────
  // Same route the fire-and-forget creation hook uses; outcomes land in
  // sms_log either way. Status text is transient UI only.
  const [smsResend, setSmsResend] = useState<Map<string, string>>(new Map());
  async function handleResendSms(bookingRef: string) {
    if (smsResend.get(bookingRef) === "sending") return;
    setSmsResend(prev => new Map(prev).set(bookingRef, "sending"));
    let outcome = "failed";
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("not signed in");
      const res = await fetch("/api/sms/booking-confirmation", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${session.access_token}` },
        body: JSON.stringify({ booking_ref: bookingRef, resend: true }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.status === "sent") outcome = "sent";
      else if (body?.status === "skipped") outcome = `skipped:${body.reason ?? ""}`;
      else outcome = "failed";
    } catch {
      outcome = "failed";
    }
    setSmsResend(prev => new Map(prev).set(bookingRef, outcome));
  }
  const smsStatusText = (s: string | undefined): string | null => {
    if (!s || s === "sending") return null;
    if (s === "sent") return "SMS sent ✓";
    if (s === "skipped:not_configured") return "SMS not configured yet";
    if (s === "skipped:already_sent") return "Already sent — one SMS per booking";
    if (s === "skipped:invalid_phone") return "No valid phone on booking";
    if (s.startsWith("skipped")) return "SMS skipped";
    return "SMS failed — see log";
  };

  // ── Rate calendar (prefill only) ───────────────────────────
  // Active periods change the PREFILLED rate at room-selection time;
  // a typed rate always wins. Silent failure degrades to category price.
  const [ratePeriods, setRatePeriods] = useState<RatePeriod[]>([]);
  const [ratePeriodLabels, setRatePeriodLabels] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    getRatePeriods()
      .then(setRatePeriods)
      .catch((err) => console.warn("[BookingsClient] rate periods unavailable (prefill uses category price):", err?.message));
  }, []);
  const [payMethod,         setPayMethod]         = useState<PaymentMethod>("cash");
  const [checkoutPayMethod, setCheckoutPayMethod] = useState<PaymentMethod>("cash");

  // ── Checkout timing — time captured when modal opens ────────
  // Used as the "actual checkout time" in the timing analysis panel.
  const [checkoutOpenedAt, setCheckoutOpenedAt] = useState<Date | null>(null);

  // ── Departure date — staff-picked actual checkout date ──────
  // Defaults to today (LOCAL date, matching the server's Dhaka clamp);
  // bounded [latest active-room check-in, today]. This is what fixes the
  // late-pressed-checkout mechanism: pressing Check Out days late no longer
  // stamps press-day as the departure. The server clamp is the backstop.
  const [checkoutDepartISO, setCheckoutDepartISO] = useState<string>("");

  // ── Documents modal ─────────────────────────────────────────
  const [docsModal,      setDocsModal]      = useState<Booking | null>(null);
  const [docsList,       setDocsList]       = useState<BookingDocument[]>([]);
  const [docsLoading,    setDocsLoading]    = useState<boolean>(false);
  const [docsError,      setDocsError]      = useState<string>("");
  // Upload form inside the documents modal
  const [docType,        setDocType]        = useState<string>("");
  const [docFile,        setDocFile]        = useState<File | null>(null);
  const [docNote,        setDocNote]        = useState<string>("");
  const [docUploading,   setDocUploading]   = useState<boolean>(false);
  const [docUploadError, setDocUploadError] = useState<string>("");

  // ── Pending documents (Create Booking form) ─────────────────
  // Documents staged before the booking exists; uploaded after createBooking.
  const [pendingDocs,      setPendingDocs]      = useState<PendingDoc[]>([]);
  const [pendingDocError,  setPendingDocError]  = useState<string>("");

  // ── Create-submit outcome ────────────────────────────────────
  // submitting: true while createBooking's DB write is in flight — disables
  // the Confirm button so a double-click can't fire twice.
  // submitError: the REAL rejection message from the DB/service (overlap,
  // RPC raise, network). Shown in a form-level banner; the form stays open.
  const [submitting,  setSubmitting]  = useState(false);
  const [submitError, setSubmitError] = useState<string>("");

  // ── Timeline modal ───────────────────────────────────────────
  // null = closed; set to a booking to show that booking's full timeline.
  const [timelineModal, setTimelineModal] = useState<Booking | null>(null);

  // Timeline modal — lazily-fetched payment + refund data.
  // Fetched when timelineModal opens; cleared when it closes.
  const [tlRefunds,  setTlRefunds]  = useState<Refund[]  | null>(null);
  const [tlPayments, setTlPayments] = useState<Payment[] | null>(null);
  const [tlLoading,  setTlLoading]  = useState(false);

  // Timeline sub-modals (Mark Disbursed, Deny Refund). z-[70] so they sit
  // above the Timeline modal (z-50).
  const [disburseModal, setDisburseModal] = useState<DisburseModalState | null>(null);
  const [denyModal,     setDenyModal]     = useState<DenyModalState     | null>(null);

  // Cancel Booking (whole-booking) modal
  const [cancelBookingModal, setCancelBookingModal] = useState<CancelBookingModalState | null>(null);

  // ── Room blocks (Phase 5.4) ─────────────────────────────────
  // blocks[] stores UI metadata; actual rows live in form.rooms[].
  const [blocks,      setBlocks]      = useState<RoomBlock[]>([]);
  const [blockDialog, setBlockDialog] = useState<BlockDialogData | null>(null);

  // Render order — groups consecutive block rows under their block card,
  // preserving form.rooms[] insertion order for single-room rows.
  const renderOrder = useMemo(() => {
    type RenderEntry =
      | { type: "block";  block: RoomBlock; rows: RoomFormRow[] }
      | { type: "single"; row:   RoomFormRow };
    const result: RenderEntry[] = [];
    const seen = new Set<string>();
    for (const row of form.rooms) {
      if (!row.blockId) {
        result.push({ type: "single", row });
      } else if (!seen.has(row.blockId)) {
        seen.add(row.blockId);
        const block = blocks.find(bl => bl.id === row.blockId);
        if (block) {
          result.push({ type: "block", block, rows: form.rooms.filter(r => r.blockId === row.blockId) });
        } else {
          // Orphaned block row (shouldn't happen) — render as single
          result.push({ type: "single", row });
        }
      }
    }
    return result;
  }, [form.rooms, blocks]);

  // ── Room-detail expanded row ─────────────────────────────────
  // Clicking a multi-room cell toggles an inline <tr> drawer below that row.
  const [expandedBookingId, setExpandedBookingId] = useState<string | null>(null);

  // Per-booking room selection for bulk check-in.
  // Key: booking.id → Set of selected booking_room_ids.
  const [bulkCheckinSelection, setBulkCheckinSelection] = useState<Record<string, Set<string>>>({});

  // ── Page view ───────────────────────────────────────────────
  // "bookings" = full booking list (existing)
  // "dues"     = outstanding-dues monitor (new)
  const [pageView,  setPageView]  = useState<"bookings" | "dues">("bookings");
  // Four mutually-exclusive buckets (2026-08-25): All / Upcoming (all
  // Confirmed — stale past-check-in rows stay IN, badged, they're the
  // highest-value chase targets) / Checked-In / Checked-Out.
  const [dueFilter, setDueFilter] = useState<"all" | "upcoming" | "checkedin" | "checkedout">("all");
  // Stay-overlap date range for the dues view — filters by the booking's
  // check-in..check-out span intersecting the range (half-open, matching
  // the overlap guard), NOT by created_at. "all" (default) = no range.
  const [duePreset,  setDuePreset]  = useState<"all" | "today" | "7d" | "30d" | "month" | "custom">("all");
  const [dueFromISO, setDueFromISO] = useState<string>("");
  const [dueToISO,   setDueToISO]   = useState<string>("");

  // ── Edit booking modal state ────────────────────────────────
  // editTarget: the booking currently being edited (null = modal closed)
  const [editTarget,  setEditTarget]  = useState<Booking | null>(null);
  const [editForm,    setEditForm]    = useState<EditFormData>({ ...EMPTY_EDIT_FORM });
  const [editErrors,  setEditErrors]  = useState<EditFormErrors>({});
  const [editSaving,  setEditSaving]  = useState<boolean>(false);

  // ── Edit confirmation modal state (risky-change review step) ─
  // confirmDiffs: row-by-row diff shown in the rose-tinted confirm modal.
  // pendingChanges: the payload staged for submit once the user confirms.
  type DiffRow = { field: string; from: string; to: string };
  const [confirmDiffs,   setConfirmDiffs]   = useState<DiffRow[] | null>(null);
  const [pendingChanges, setPendingChanges] = useState<import("@/services/bookingsService").UpdateBookingPayload | null>(null);

  // ── Mid-stay operation modals (Phase 7) ────────────────────
  const [cancelRoomModal, setCancelRoomModal] = useState<CancelRoomModalState | null>(null);
  const [extendRoomModal, setExtendRoomModal] = useState<ExtendRoomModalState | null>(null);

  // ── Per-room NORMAL checkout modal (on-time / late departure) ──
  const [checkoutRoomModal, setCheckoutRoomModal] = useState<null | {
    bookingId: string; bookingRoomId: string; guestName: string; roomLabel: string;
    scheduledCheckIn: string; scheduledCheckOut: string; currentStatus: string;
  }>(null);
  const [checkoutRoomBusy, setCheckoutRoomBusy] = useState(false);
  const [checkoutRoomOpenedAt, setCheckoutRoomOpenedAt] = useState<Date | null>(null);
  const [checkoutRoomError, setCheckoutRoomError] = useState<string | null>(null);
  // Staff-picked departure date for the per-room checkout — same bounds and
  // Dhaka-clamp backstop as the booking-level picker.
  const [checkoutRoomDepartISO, setCheckoutRoomDepartISO] = useState<string>("");

  // ── Phase 7.6: bulk check-in preflight modal ───────────────
  const [bulkCheckinModal, setBulkCheckinModal] = useState<BulkCheckinModalState>({
    open: false, bookingId: null, roomIds: [], forceFuture: false,
    status: "idle", failures: [], errorMessage: null,
  });

  // ── Derived (Create Booking form) ──────────────────────────

  /** Total nights across all room rows (sum). */
  const totalNights = useMemo(
    () => form.rooms.reduce((sum, r) => sum + rowNights(r), 0),
    [form.rooms]
  );

  /** Actual stay length for the summary strip: nights from the earliest
   *  check-in to the latest check-out across room rows — 4 rooms booked
   *  6→8 Aug is a 2-night stay, not 8. Rows without valid dates are
   *  ignored. totalNights (the per-room sum) still drives the grand-total
   *  maths and the "Auto-computed from all room rows" helper text. */
  const stayNights = useMemo(() => {
    let minIn = "", maxOut = "";
    for (const r of form.rooms) {
      if (!r.checkIn || !r.checkOut || rowNights(r) <= 0) continue;
      if (!minIn  || r.checkIn  < minIn)  minIn  = r.checkIn;   // ISO strings — lexicographic compare is date order
      if (!maxOut || r.checkOut > maxOut) maxOut = r.checkOut;
    }
    return minIn && maxOut ? calcNights(minIn, maxOut) : 0;
  }, [form.rooms]);

  /** Grand total charge: Σ bookingRate (or fixedRate or room price) × nights per row. */
  const grandTotal = useMemo(
    () => form.rooms.reduce((sum, r) => {
      const n     = rowNights(r);
      const found = rooms.find(x => x.roomNumber === r.room.trim());
      const fixed   = parseFloat(r.fixedRate)  || getCategoryPrice(found?.category?.toLowerCase() ?? "", categories) || 0;
      const booking = parseFloat(r.bookingRate) || fixed;
      return sum + booking * n;
    }, 0),
    [form.rooms, rooms]
  );

  /** Per-row conflict against existing bookings (Layer A real-time feedback). */
  const roomConflicts = useMemo((): Record<string, Booking | null> => {
    const result: Record<string, Booking | null> = {};
    for (const r of form.rooms) {
      if (!r.room || !r.checkIn || !r.checkOut || rowNights(r) <= 0) { result[r.id] = null; continue; }
      result[r.id] = findRoomConflict(bookings, r.room.trim(), r.checkIn, r.checkOut) ?? null;
    }
    return result;
  }, [bookings, form.rooms]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Per-row duplicate conflict — same room number with overlapping dates in sibling rows. */
  const duplicateConflicts = useMemo((): Record<string, RoomFormRow | null> => {
    const result: Record<string, RoomFormRow | null> = {};
    for (const r of form.rooms) {
      if (!r.room || !r.checkIn || !r.checkOut || rowNights(r) <= 0) { result[r.id] = null; continue; }
      const sibling = form.rooms.find(other =>
        other.id !== r.id &&
        other.room.trim() !== "" &&
        other.room.trim() === r.room.trim() &&
        bookingDatesOverlap(other.checkIn, other.checkOut, r.checkIn, r.checkOut)
      ) ?? null;
      result[r.id] = sibling;
    }
    return result;
  }, [form.rooms]);

  // Live amountPaid for the booking in the checkout confirmation modal.
  // Updates in real-time when the staff records a payment inside the modal.
  const liveAmountPaid = useMemo(() => {
    if (!checkoutConfirm) return 0;
    return bookings.find(b => b.id === checkoutConfirm.id)?.amountPaid
      ?? checkoutConfirm.amountPaid;
  }, [bookings, checkoutConfirm?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Payment derived values for the Create Booking form
  const amountPaidNum   = parseFloat(form.amountPaid) || 0;
  const dueAmount       = Math.max(0, grandTotal - amountPaidNum);
  const formPayStatus   = derivePaymentStatus(grandTotal, amountPaidNum, form.status);

  const tabFilteredBookings =
    activeFilter === "All" ? bookings : bookings.filter(b => b.status === activeFilter);

  // Identifier-aware search (2026-08-25, lib/searchBookings):
  // ref/phone queries are EXACT-IDENTIFIER searches and override the date
  // range (searching for a specific booking must find it regardless of the
  // visible window); text searches respect the range as before. The range
  // state is never mutated here — clearing the search restores the ranged
  // view exactly.
  const searchClass = useMemo(
    () => (searchQuery.trim() ? classifyBookingSearch(searchQuery) : null),
    [searchQuery],
  );
  const identifierSearchActive =
    searchClass !== null && searchClass.kind !== "text";
  const dateRangeActive = dateFilterActive && !!(dateFrom || dateTo);

  /** True when a booking's check-in falls inside the active range. */
  const inDateRange = (b: Booking): boolean => {
    if (!b.checkInISO) return true;   // no ISO date → don't exclude
    if (dateFrom && b.checkInISO < dateFrom) return false;
    if (dateTo   && b.checkInISO > dateTo)   return false;
    return true;
  };

  const filteredBookings = useMemo(() => {
    let result = tabFilteredBookings;

    if (searchClass && searchClass.kind !== "text") {
      // Identifier search: ALL dates; refs rank before phone-prefix hits.
      return rankIdentifierMatches(
        result.filter(b => matchesIdentifier(b, searchClass)),
        searchClass,
      );
    }

    // Date filter (check-in date range — uses ISO string for safe cross-browser comparison)
    if (dateRangeActive) result = result.filter(inDateRange);

    // Text search filter
    if (searchClass) {
      result = result.filter(b => matchesText(b, searchClass.q));
    }

    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabFilteredBookings, searchClass, dateFilterActive, dateFrom, dateTo]);

  // Reset to page 1 whenever the filter set changes
  useEffect(() => {
    setCurrentPage(1);
  }, [activeFilter, searchQuery, dateFilterActive, dateFrom, dateTo]);

  const pagedBookings = filteredBookings.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );
  const totalPages = Math.ceil(filteredBookings.length / PAGE_SIZE);

  const counts: Record<string, number> = {
    All:           bookings.length,
    Confirmed:     bookings.filter(b => b.status === "Confirmed").length,
    "Checked In":  bookings.filter(b => b.status === "Checked In").length,
    "Checked Out": bookings.filter(b => b.status === "Checked Out").length,
    Cancelled:     bookings.filter(b => b.status === "Cancelled").length,
  };

  // ── Dues view derived values ────────────────────────────────
  // All bookings with any outstanding balance, regardless of status.
  // Uses calcTrueDue() so early deductions and additional discounts are
  // accounted for — guests who left early and fully paid their reduced bill
  // will not appear here as having an outstanding balance.
  const dueBookings = useMemo(
    () => bookings.filter(b => calcTrueDue(b) > 0),
    [bookings]
  );

  // ── Stay-overlap range filter (2026-08-25) ──
  // A booking is "in range" when its stay span [checkIn, checkOut)
  // intersects [from, to+1) — half-open, byte-matching the overlap guard's
  // daterange semantics. Bookings with missing span data are never hidden.
  const rangedDueBookings = useMemo(() => {
    if (duePreset === "all" || !dueFromISO || !dueToISO) return dueBookings;
    const toExclusive = (() => {
      const d = new Date(`${dueToISO}T12:00:00`);
      d.setDate(d.getDate() + 1);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    })();
    return dueBookings.filter(b => {
      const ci = b.checkInISO  ?? "";
      const co = b.checkOutISO ?? "";
      if (!ci || !co) return true;   // never hide a due for missing span data
      return ci < toExclusive && co > dueFromISO;
    });
  }, [dueBookings, duePreset, dueFromISO, dueToISO]);

  /** Stale chase target: still Confirmed but the check-in date has passed. */
  const isStaleConfirmed = (b: Booking) =>
    b.status === "Confirmed" && !!b.checkInISO && b.checkInISO < localTodayISO();

  const filteredDueBookings = useMemo(() => {
    if (dueFilter === "upcoming")   return rangedDueBookings.filter(b => b.status === "Confirmed");
    if (dueFilter === "checkedin")  return rangedDueBookings.filter(b => b.status === "Checked In");
    if (dueFilter === "checkedout") return rangedDueBookings.filter(b => b.status === "Checked Out");
    return rangedDueBookings;
  }, [rangedDueBookings, dueFilter]);

  // Banner + tiles reflect the RANGED set ("dues on stays in range");
  // every figure via calcTrueDue per the due-display rule.
  const totalOutstanding = useMemo(
    () => rangedDueBookings.reduce((sum, b) => sum + calcTrueDue(b), 0),
    [rangedDueBookings]
  );
  const dueBuckets = useMemo(() => {
    const upcoming  = rangedDueBookings.filter(b => b.status === "Confirmed");
    const checkedIn = rangedDueBookings.filter(b => b.status === "Checked In");
    const checkedOut = rangedDueBookings.filter(b => b.status === "Checked Out");
    const sum = (a: Booking[]) => a.reduce((s, b) => s + calcTrueDue(b), 0);
    return {
      upcomingCount:   upcoming.length,
      upcomingSum:     sum(upcoming),
      upcomingStale:   upcoming.filter(isStaleConfirmed).length,
      checkedInCount:  checkedIn.length,
      checkedInSum:    sum(checkedIn),
      checkedOutCount: checkedOut.length,
      checkedOutSum:   sum(checkedOut),
      overrideCount:   checkedOut.filter(b => b.checkoutOverride?.used).length,
    };
  }, [rangedDueBookings]);

  /** Range presets — mirrors Room Analytics (no launch floor: dues are live-ops). */
  function applyDuePreset(p: "all" | "today" | "7d" | "30d" | "month") {
    setDuePreset(p);
    const today = localTodayISO();
    if (p === "all")   { setDueFromISO("");  setDueToISO("");  return; }
    if (p === "today") { setDueFromISO(today); setDueToISO(today); return; }
    if (p === "month") {
      const d = new Date();
      setDueFromISO(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`);
      setDueToISO(today);
      return;
    }
    const back = p === "7d" ? 6 : 29;
    const d = new Date();
    d.setDate(d.getDate() - back);
    setDueFromISO(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`);
    setDueToISO(today);
  }

  // Threshold above which a due amount is flagged as "high" with an extra icon
  const HIGH_DUE_THRESHOLD = 500;

  // ── Edit modal derived values ──────────────────────────────

  /** Grand total across all editable rooms: Σ bookingRate × nights. */
  const editGrandTotal = useMemo(
    () => editForm.rooms.reduce((sum, r) => {
      const n    = calcNights(r.checkIn, r.checkOut);
      const rate = parseFloat(r.bookingRate) || 0;
      return sum + n * rate;
    }, 0),
    [editForm.rooms],
  );

  /** Total nights across all rooms (including locked). */
  const editTotalNights = useMemo(
    () => editForm.rooms.reduce((sum, r) => sum + calcNights(r.checkIn, r.checkOut), 0),
    [editForm.rooms],
  );

  /** Per-row conflict against existing bookings. Keyed by EditRoomRow.id. */
  const editRoomConflicts = useMemo((): Record<string, Booking | null> => {
    if (!editTarget) return {};
    const result: Record<string, Booking | null> = {};
    for (const r of editForm.rooms) {
      if (r.locked || !r.room.trim() || !r.checkIn || !r.checkOut) { result[r.id] = null; continue; }
      if (calcNights(r.checkIn, r.checkOut) <= 0)                   { result[r.id] = null; continue; }
      result[r.id] = findRoomConflict(bookings, r.room.trim(), r.checkIn, r.checkOut, editTarget.id) ?? null;
    }
    return result;
  }, [bookings, editForm.rooms, editTarget?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Per-row duplicate conflict — same room number with overlapping dates in sibling rows.
   *  Locked rows participate (an editable row must not duplicate a locked sibling). */
  const editDuplicateConflicts = useMemo((): Record<string, EditRoomRow | null> => {
    const result: Record<string, EditRoomRow | null> = {};
    for (const r of editForm.rooms) {
      if (!r.room.trim() || !r.checkIn || !r.checkOut || calcNights(r.checkIn, r.checkOut) <= 0) {
        result[r.id] = null; continue;
      }
      const sibling = editForm.rooms.find(other =>
        other.id !== r.id &&
        other.room.trim() !== "" &&
        other.room.trim() === r.room.trim() &&
        bookingDatesOverlap(other.checkIn, other.checkOut, r.checkIn, r.checkOut)
      ) ?? null;
      result[r.id] = sibling;
    }
    return result;
  }, [editForm.rooms]);

  const editHasConflicts =
    Object.values(editRoomConflicts).some(Boolean) ||
    Object.values(editDuplicateConflicts).some(Boolean);

  const editHasChanges = editTarget !== null && (
    editForm.guestName   !== editTarget.guestName                   ||
    editForm.phone       !== (editTarget.phone ?? "")               ||
    editForm.email       !== (editTarget.email ?? "")               ||
    editForm.totalGuests !== editTarget.totalGuests                 ||
    JSON.stringify(editForm.additionalGuests) !==
      JSON.stringify(editTarget.additionalGuests ?? [])             ||
    editForm.rooms.some(r => {
      const orig = editTarget.rooms.find(br => br.id === r.id);
      if (!orig || r.locked) return false;
      return (
        r.room.trim()     !== orig.roomNumber     ||
        r.checkIn         !== orig.checkInISO     ||
        r.checkOut        !== orig.checkOutISO    ||
        parseFloat(r.bookingRate) !== orig.bookingRate
      );
    })
  );

  // ── Auto-scroll effect for ?room= param ────────────────────
  useEffect(() => {
    if (roomParam && !hasAutoScrolled && pageView === "bookings") {
      // Route via THE availability formula (2026-08-31): the old containment
      // check here (any active booking merely CONTAINING the room, no dates,
      // no row status) hijacked clicks on released rooms into the parent
      // booking's edit modal — a partially released multi-room booking made
      // its freed rooms unbookable from the Room Board for its whole
      // remaining life. Now: edit modal ONLY when a BLOCKING row occupies
      // the room TODAY (half-open [today, tomorrow)); released rooms fall
      // through to the create form with the room pre-selected.
      const today = localTodayISO();
      const tomorrow = (() => {
        const d = new Date(`${today}T12:00:00`);
        d.setDate(d.getDate() + 1);
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      })();
      const occupiedBooking = findRoomConflict(bookings, roomParam, today, tomorrow);

      if (occupiedBooking) {
        // Room is occupied — open that booking's details instead of new booking form
        setEditTarget(occupiedBooking);
        setFormOpen(false);
        setHasAutoScrolled(true);
        return;
      }

      // Room is available — proceed with new booking form highlighting
      const timer = setTimeout(() => {
        const target = document.querySelector(`[data-room-cell="${roomParam}"]`);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
          // Optional: add a brief highlight animation
          target.classList.add("ring-2", "ring-amber-400", "ring-offset-2");
          setTimeout(() => target.classList.remove("ring-2", "ring-amber-400", "ring-offset-2"), 1500);
          setHasAutoScrolled(true);
        }
      }, 100);
      return () => clearTimeout(timer);
    }
  }, [roomParam, hasAutoScrolled, pageView, bookings]);

  // ── Effects ────────────────────────────────────────────────
  useEffect(() => {
    if (initialRoom) {
      setForm(f => ({
        ...f,
        rooms: f.rooms.map((r, i) => i === 0 ? { ...r, room: initialRoom, checkIn: r.checkIn || localTodayISO() } : r),
      }));
      setFormOpen(true);
    }
  }, [initialRoom]);

  // Re-pull room categories whenever the booking form opens, so a minimum
  // rate (or price/name change) set by an admin mid-session reaches this
  // session without a reload — the floor guard and the MINIMUM pill both
  // read the shared `categories`. Fire-and-forget: refreshCategories catches
  // its own errors and keeps the cached list, so the form opens instantly
  // and never breaks on a failed refresh. Covers BOTH open paths (New
  // Booking button and the ?room= deep-link) since both flip formOpen.
  useEffect(() => {
    if (formOpen) void refreshCategories();
  }, [formOpen, refreshCategories]);

  useEffect(() => {
    if (!successMsg) return;
    const t = setTimeout(() => setSuccessMsg(""), 4000);
    return () => clearTimeout(t);
  }, [successMsg]);

  // Close payment modal on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") closePayModal();
    }
    if (payModal) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [payModal]);

  // Close checkout confirmation modal on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") closeCheckoutConfirm();
    }
    if (checkoutConfirm) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [checkoutConfirm]);

  // Close timeline modal on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setTimelineModal(null);
    }
    if (timelineModal) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [timelineModal]);

  // Fetch refunds + payments when Timeline modal opens (or switches booking).
  // Clears on close. Stale fetch is discarded via the `cancelled` flag.
  useEffect(() => {
    if (!timelineModal) {
      setTlRefunds(null);
      setTlPayments(null);
      return;
    }
    let cancelled = false;
    setTlLoading(true);
    setTlRefunds(null);
    setTlPayments(null);
    Promise.all([
      bookingsService.listRefunds(timelineModal.id),
      bookingsService.listPayments(timelineModal.id),
    ]).then(([refunds, payments]) => {
      if (!cancelled) {
        setTlRefunds(refunds);
        setTlPayments(payments);
      }
    }).catch(err => {
      if (!cancelled) console.error("[Timeline] Failed to load refunds/payments:", err);
    }).finally(() => {
      if (!cancelled) setTlLoading(false);
    });
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timelineModal?.id]);

  // Close documents modal on Escape
  useEffect(() => {
    function onKey(e: KeyboardEvent) { if (e.key === "Escape") closeDocsModal(); }
    if (docsModal) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [docsModal]); // eslint-disable-line react-hooks/exhaustive-deps

  // Collapse expanded room-detail row on Escape
  useEffect(() => {
    if (!expandedBookingId) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setExpandedBookingId(null);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [expandedBookingId]);

  // ── Room-detail row toggle ──────────────────────────────────
  function toggleExpandedBooking(bookingId: string) {
    const isCollapsing = expandedBookingId === bookingId;
    setExpandedBookingId(isCollapsing ? null : bookingId);
    if (isCollapsing) {
      setBulkCheckinSelection(prev => { const next = { ...prev }; delete next[bookingId]; return next; });
    }
  }

  function getBulkSelection(bookingId: string): Set<string> {
    return bulkCheckinSelection[bookingId] ?? new Set();
  }

  function toggleRoomBulkSelection(bookingId: string, roomId: string) {
    setBulkCheckinSelection(prev => {
      const current = new Set(prev[bookingId] ?? []);
      if (current.has(roomId)) current.delete(roomId);
      else current.add(roomId);
      return { ...prev, [bookingId]: current };
    });
  }

  function toggleAllEligibleRooms(bookingId: string, confirmedRoomIds: string[]) {
    setBulkCheckinSelection(prev => {
      const current = prev[bookingId] ?? new Set<string>();
      const allSelected = confirmedRoomIds.every(id => current.has(id));
      return { ...prev, [bookingId]: allSelected ? new Set() : new Set(confirmedRoomIds) };
    });
  }

  // Pre-fill edit form from editTarget.rooms[] when a booking is selected
  useEffect(() => {
    if (!editTarget) return;
    const editRooms: EditRoomRow[] = editTarget.rooms.map(br => {
      // Look up published rate from hotel rooms catalog; fall back to bookingRate
      const catalogRoom = rooms.find(hr => hr.roomNumber === br.roomNumber);
      return {
        id:           br.id,
        room:         br.roomNumber,
        originalRoom: br.roomNumber,
        checkIn:      br.checkInISO,
        checkOut:     br.checkOutISO,
        fixedRate:    String(getCategoryPrice(catalogRoom?.category?.toLowerCase() ?? "", categories) ?? br.bookingRate),
        bookingRate:  String(br.bookingRate),
        status:       br.status,
        locked:       br.status !== "Confirmed",
      };
    });
    setEditForm({
      guestName:        editTarget.guestName,
      phone:            editTarget.phone            ?? "",
      email:            editTarget.email            ?? "",
      totalGuests:      editTarget.totalGuests,
      additionalGuests: editTarget.additionalGuests ?? [],
      rooms:            editRooms,
      amountPaid:       String(editTarget.amountPaid),
    });
    setEditGuestsDraft(null);
    setEditErrors({});
  }, [editTarget?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Close confirmation modal on Escape — leaves edit modal open behind it
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") handleConfirmCancel();
    }
    if (confirmDiffs !== null) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmDiffs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Close edit booking modal on Escape (skip when confirm overlay is on top)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        if (confirmDiffs !== null) return;   // confirm modal handles this ESC
        handleEditCancel();
      }
    }
    if (editTarget) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [editTarget, confirmDiffs]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prevent body scroll when edit modal is open
  useEffect(() => {
    if (editTarget) {
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
    return () => { document.body.style.overflow = ""; };
  }, [editTarget]);

  // Note: editGrandTotal (useMemo above) replaces the old per-room totalAmount
  // auto-recompute effect. No separate useEffect needed — the memo recomputes
  // reactively whenever editForm.rooms changes.

  // ── Core form field handler (booking-level fields only) ────
  type BookingLevelField = "guest" | "phone" | "email" | "status" | "totalGuests" | "additionalGuests" | "amountPaid" | "bookedByEmployeeId";
  function setField<K extends BookingLevelField>(key: K, value: FormData[K]) {
    setForm(prev => ({ ...prev, [key]: value }));
    if (key === "guest" && errors.guest) setErrors(prev => ({ ...prev, guest: undefined }));
    if (key === "email" && errors.email) setErrors(prev => ({ ...prev, email: undefined }));
  }

  // ── Room row mutation helpers ───────────────────────────────

  /** Append a new room row, copying dates from the first row for convenience. */
  function addRoom() {
    const first = form.rooms[0];
    setForm(prev => ({
      ...prev,
      rooms: [...prev.rooms, { ...makeEmptyRoomRow(), checkIn: first?.checkIn ?? "", checkOut: first?.checkOut ?? "" }],
    }));
  }

  /** Remove a room row by id, also cleaning up its errors. */
  function removeRoom(id: string) {
    setForm(prev => ({ ...prev, rooms: prev.rooms.filter(r => r.id !== id) }));
    setErrors(prev => {
      if (!prev.rooms) return prev;
      const { [id]: _removed, ...rest } = prev.rooms;
      return { ...prev, rooms: Object.keys(rest).length > 0 ? rest : undefined };
    });
  }

  /** Patch a room row by id. Imperative rate auto-fill fires when "room" key is in patch. */
  function updateRoom(id: string, patch: Partial<Omit<RoomFormRow, "id">>) {
    // Single patch mapper used for BOTH the state update and the entry-time
    // check below, so the checked values can never drift from what's stored.
    const applyPatch = (r: RoomFormRow): RoomFormRow => {
      if (r.id !== id) return r;
      const updated = { ...r, ...patch };
      if ("room" in patch) {
        const found = rooms.find(x => x.roomNumber === updated.room.trim());
        if (found) {
          // PREFILL ONLY (rate calendar, 2026-08-19). Resolution order:
          // manual entry > active rate period covering the row's CHECK-IN
          // date > category default. This fires solely at room-selection
          // time — typing a rate afterwards always wins, the min-rate
          // floor below is untouched, and existing bookings never
          // recalculate. fixedRate stays the published category price.
          const catPrice = getCategoryPrice(found.category?.toLowerCase() ?? "", categories);
          const period   = findRatePeriod(ratePeriods, found.category?.toLowerCase() ?? "", updated.checkIn);
          updated.fixedRate   = String(catPrice);
          updated.bookingRate = String(period ? period.rate : catPrice);
        }
      }
      return updated;
    };

    setForm(prev => ({ ...prev, rooms: prev.rooms.map(applyPatch) }));

    // Rate-period label bookkeeping (display only, under the rate field).
    if ("room" in patch) {
      const sel  = rooms.find(x => x.roomNumber === (patch.room ?? "").trim());
      const per  = sel ? findRatePeriod(ratePeriods, sel.category?.toLowerCase() ?? "",
        (form.rooms.find(r => r.id === id)?.checkIn ?? (patch as { checkIn?: string }).checkIn ?? "")) : null;
      setRatePeriodLabels(prev => {
        const next = new Map(prev);
        if (per) next.set(id, per.label); else next.delete(id);
        return next;
      });
    }

    // ── Row-error housekeeping + ENTRY-TIME floor check ───────
    // 1. Clear errors for the fields just edited (existing behaviour).
    // 2. Immediately re-flag the rate if the updated row is below its
    //    category minimum — the user learns while typing, not at Confirm.
    //    Informational for admins too (they can still proceed via the
    //    submit-time override dialog); the submit guard stays the backstop
    //    for paste/autofill paths that skip onChange.
    const current = form.rooms.find(r => r.id === id);
    if (!current) return;
    const updatedRow = applyPatch(current);

    const rowErrors: NonNullable<FormErrors["rooms"]>[string] = { ...(errors.rooms?.[id] ?? {}) };
    for (const k of Object.keys(patch) as Array<keyof typeof rowErrors>) {
      if (k in rowErrors) delete rowErrors[k as keyof typeof rowErrors];
    }

    if ("bookingRate" in patch || "room" in patch) {
      const floor   = resolveCategoryFloor(updatedRow.room.trim(), rooms, categories);
      const rateNum = parseFloat(updatedRow.bookingRate);
      if (floor && !isNaN(rateNum) && rateNum < floor.minRate) {
        rowErrors.bookingRate = floorErrorMessage({
          rowId:        id,
          roomNumber:   updatedRow.room.trim(),
          categoryName: floor.categoryName,
          rate:         rateNum,
          minRate:      floor.minRate,
        });
      }
    }

    setErrors(prev => {
      const merged = { ...prev.rooms, [id]: Object.keys(rowErrors).length > 0 ? rowErrors : undefined };
      const filtered = Object.fromEntries(
        Object.entries(merged).filter(([, v]) => v !== undefined)
      ) as NonNullable<FormErrors["rooms"]>;
      return { ...prev, rooms: Object.keys(filtered).length > 0 ? filtered : undefined };
    });
  }

  // ── Block manipulation helpers ──────────────────────────────

  /** Remove a block and all its rows from form.rooms[], cleaning up errors. */
  function removeBlock(blockId: string) {
    const toRemove = form.rooms.filter(r => r.blockId === blockId).map(r => r.id);
    setForm(prev => ({ ...prev, rooms: prev.rooms.filter(r => r.blockId !== blockId) }));
    setBlocks(prev => prev.filter(bl => bl.id !== blockId));
    setErrors(prev => {
      if (!prev.rooms) return prev;
      const cleaned = Object.fromEntries(
        Object.entries(prev.rooms).filter(([id]) => !toRemove.includes(id))
      ) as NonNullable<FormErrors["rooms"]>;
      return { ...prev, rooms: Object.keys(cleaned).length > 0 ? cleaned : undefined };
    });
  }

  function toggleBlockExpanded(blockId: string) {
    setBlocks(prev => prev.map(bl => bl.id === blockId ? { ...bl, expanded: !bl.expanded } : bl));
  }

  /** Remove a single row from a block; if it was the last row, remove the block too. */
  function removeRowFromBlock(rowId: string) {
    const row = form.rooms.find(r => r.id === rowId);
    if (!row?.blockId) return;
    const remaining = form.rooms.filter(r => r.blockId === row.blockId && r.id !== rowId);
    if (remaining.length === 0) {
      removeBlock(row.blockId);
    } else {
      removeRoom(rowId);   // reuses existing error-cleanup logic
    }
  }

  // ── Block dialog open/confirm ────────────────────────────────

  function openBlockDialog(
    bookingContextRef?: string,
    bookingPrimaryCheckIn?: string,
    bookingPrimaryCheckOut?: string,
  ) {
    const lastBlock = blocks[blocks.length - 1];
    // In add-to-existing mode: seed from the booking's primary dates.
    // In new-booking mode: seed from the last block or first form row (existing behaviour).
    const defaultCheckIn  = bookingPrimaryCheckIn
      ?? lastBlock?.checkIn  ?? form.rooms[0]?.checkIn  ?? "";
    const defaultCheckOut = bookingPrimaryCheckOut
      ?? lastBlock?.checkOut ?? form.rooms[0]?.checkOut ?? "";
    // Build one section per unique category, sorted
    const uniqueCats = [...new Set(rooms.map(r => r.category))].sort();
    const sections: Record<string, BlockDialogSection> = {};
    uniqueCats.forEach((cat, i) => {
      sections[cat] = {
        expanded:    i === 0,           // first category open by default
        selected:    new Set<string>(),
        bookingRate: defaultRateForCategory(categories, cat),
        rateEdited:  false,
      };
    });
    setBlockDialog({
      checkIn: defaultCheckIn, checkOut: defaultCheckOut, sections,
      bookingContextRef, bookingPrimaryCheckIn, bookingPrimaryCheckOut,
    });
  }

  function confirmBlockDialog() {
    const bd = blockDialog;
    if (!bd) return;

    // ── Add-to-existing mode (opened from booking drawer) ──────────────
    // Call addRoomToBooking() for each selected room instead of pushing to
    // form.rooms[]. SEQUENTIALLY (2026-09-27, BK-1928): un-awaited parallel
    // adds raced the total recompute — each transaction's SUM missed the
    // other's uncommitted row and the last commit stored a short total.
    if (bd.bookingContextRef) {
      const ref = bd.bookingContextRef;
      const toAdd: { roomNumber: string; rate: number }[] = [];
      for (const [, section] of Object.entries(bd.sections)) {
        if (section.selected.size === 0) continue;
        const rate = parseFloat(section.bookingRate) || 0;
        for (const roomNumber of section.selected) toAdd.push({ roomNumber, rate });
      }
      void (async () => {
        for (const { roomNumber, rate } of toAdd) {
          await ctxAddRoomToBooking(ref, roomNumber, bd.checkIn, bd.checkOut, rate);
        }
      })();
      setBlockDialog(null);
      return;
    }

    // ── New-booking mode (existing behaviour) ──────────────────────────
    const newBlocks: RoomBlock[] = [];
    const newRows: RoomFormRow[] = [];
    for (const [category, section] of Object.entries(bd.sections)) {
      if (section.selected.size === 0) continue;
      const blockId = crypto.randomUUID();
      newBlocks.push({
        id: blockId,
        category,
        checkIn:     bd.checkIn,
        checkOut:    bd.checkOut,
        bookingRate: section.bookingRate,
        expanded:    false,
      });
      const sortedSelected = [...section.selected].sort((a, b) =>
        a.localeCompare(b, undefined, { numeric: true })
      );
      for (const roomNumber of sortedSelected) {
        const hotelRoom = rooms.find(r => r.roomNumber === roomNumber);
        newRows.push({
          id:          crypto.randomUUID(),
          blockId,
          room:        roomNumber,
          checkIn:     bd.checkIn,
          checkOut:    bd.checkOut,
          fixedRate:   String(getCategoryPrice(hotelRoom?.category?.toLowerCase() ?? "", categories) ?? 0),
          bookingRate: section.bookingRate,
        });
      }
    }
    if (newBlocks.length === 0) return;   // nothing selected

    // If the ONLY existing row is the default empty stub (all fields blank,
    // no blockId), remove it before appending block rows — otherwise it
    // blocks validation when the user goes all-blocks with no manual rooms.
    const isCompletelyEmpty = (r: RoomFormRow) =>
      !r.blockId         &&
      r.room.trim() === "" &&
      r.checkIn     === "" &&
      r.checkOut    === "" &&
      r.fixedRate   === "" &&
      r.bookingRate === "";

    setForm(prev => {
      const surviving =
        prev.rooms.length === 1 && isCompletelyEmpty(prev.rooms[0])
          ? []
          : prev.rooms;
      return { ...prev, rooms: [...surviving, ...newRows] };
    });
    setBlocks(prev => [...prev, ...newBlocks]);
    setBlockDialog(null);
  }

  // ── Block dialog helpers ─────────────────────────────────────

  /** Update check-in or check-out on the block dialog; prune selections that
   *  are no longer available under the new dates. */
  function handleBlockDialogDateChange(field: "checkIn" | "checkOut", value: string) {
    setBlockDialog(prev => {
      if (!prev) return null;
      const next = { ...prev, [field]: value };
      const newCheckIn  = field === "checkIn"  ? value : prev.checkIn;
      const newCheckOut = field === "checkOut" ? value : prev.checkOut;
      if (!newCheckIn || !newCheckOut) return next;
      // Prune selections that are no longer available
      const updatedSections: Record<string, BlockDialogSection> = {};
      for (const [cat, sec] of Object.entries(next.sections)) {
        const available = findAvailableRoomsForCategory(
          rooms, bookings, form.rooms, cat, newCheckIn, newCheckOut
        );
        const availSet = new Set(available.map(r => r.roomNumber));
        const prunedSelected = new Set([...sec.selected].filter(rn => availSet.has(rn)));
        updatedSections[cat] = {
          ...sec,
          selected: prunedSelected,
          bookingRate: sec.rateEdited ? sec.bookingRate : defaultRateForCategory(categories, cat),
        };
      }
      return { ...next, sections: updatedSections };
    });
  }

  /** Toggle the accordion expanded state for a category section. */
  function toggleBlockDialogSection(cat: string) {
    setBlockDialog(prev => {
      if (!prev) return null;
      const sec = prev.sections[cat];
      if (!sec) return prev;
      return {
        ...prev,
        sections: { ...prev.sections, [cat]: { ...sec, expanded: !sec.expanded } },
      };
    });
  }

  /** Select or deselect all available rooms in a category section. */
  function toggleBlockDialogSelectAll(cat: string, checkIn: string, checkOut: string, selectAll: boolean) {
    setBlockDialog(prev => {
      if (!prev) return null;
      const available = findAvailableRoomsForCategory(
        rooms, bookings, form.rooms, cat, checkIn, checkOut
      );
      const newSelected = selectAll
        ? new Set(available.map(r => r.roomNumber))
        : new Set<string>();
      return {
        ...prev,
        sections: {
          ...prev.sections,
          [cat]: { ...prev.sections[cat], selected: newSelected },
        },
      };
    });
  }

  // ── Mid-stay modal handlers (Phase 7) ──────────────────────

  // ── Per-room NORMAL checkout (on-time / late) ───────────────
  function openCheckoutRoomModal(b: Booking, r: BookingRoom) {
    setCheckoutRoomError(null);
    setCheckoutRoomOpenedAt(new Date());
    setCheckoutRoomDepartISO(localTodayISO());   // departure defaults to today (local)
    setCheckoutRoomModal({
      bookingId:         b.id,
      bookingRoomId:     r.id,
      guestName:         b.guestName,
      roomLabel:         `Room ${r.roomNumber} · ${catDisplay(r.roomCategory)}`,
      scheduledCheckIn:  r.checkInISO ?? "",
      scheduledCheckOut: r.checkOutISO ?? "",
      currentStatus:     r.status,
    });
  }

  async function submitCheckoutRoom() {
    if (!checkoutRoomModal) return;
    setCheckoutRoomBusy(true);
    setCheckoutRoomError(null);
    try {
      // Staff-picked departure date (defaults to local today) — the RPC clamps
      // to [check_in, Dhaka today] as the backstop.
      const actualISO = checkoutRoomDepartISO || localTodayISO();
      await ctxCheckoutBookingRoom(checkoutRoomModal.bookingRoomId, actualISO);
      setCheckoutRoomModal(null);
    } catch (e) {
      setCheckoutRoomError(e instanceof Error ? e.message : "Check-out failed — please try again.");
    } finally {
      setCheckoutRoomBusy(false);
    }
  }

  function openCancelRoomModal(booking: Booking, room: BookingRoom) {
    const rate      = room.bookingRate;
    const nights    = room.nights;
    const scheduled = room.checkOutISO ?? "";

    let defaultActualCheckOut = "";
    let removedAmount         = 0;

    if (room.status === "Confirmed") {
      // Pre-checkin cancel: full room contribution removed from total
      removedAmount = rate * nights;
    } else {
      // Early departure: default actualCheckOut to today, compute unstayed nights
      defaultActualCheckOut = TODAY;
      const earlyNightsCount = earlyNights(scheduled, TODAY, nights);
      removedAmount = rate * earlyNightsCount;
    }

    // Detect scenario at open time so we can pre-fill the refund input correctly.
    // overpayment = how much the guest has paid above the new (post-cancel) total.
    const newTotal    = booking.totalAmount - removedAmount;
    const overpayment = Math.max(0, booking.amountPaid - newTotal);

    setCancelRoomModal({
      bookingRoomId:     room.id,
      bookingRef:        booking.id,
      roomNumber:        room.roomNumber,
      currentStatus:     room.status,
      paidAmount:        booking.amountPaid,
      scheduledCheckOut: scheduled,
      bookingRate:       rate,
      nights:            nights,
      actualCheckOut:     defaultActualCheckOut,
      refundAmount:       overpayment > 0 ? String(overpayment) : "",
      refundReason:       overpayment > 0 ? `Cancellation refund — Room ${room.roomNumber}` : "",
      disbursementMethod: "",
      disbursementNotes:  "",
      submitting:         false,
      error:              null,
    });
  }

  // ── Phase 8.5: Cancel Booking + refund disburse/deny ──────────

  function openCancelBookingModal(booking: Booking) {
    const extrasTotal = booking.extraCharges.reduce((sum, e) => sum + e.amount, 0);
    const overpayment = Math.max(0, booking.amountPaid - extrasTotal);
    setCancelBookingModal({
      bookingRef:   booking.id,
      guestName:    booking.guestName,
      rooms:        booking.rooms,
      totalAmount:  booking.totalAmount,
      paidAmount:   booking.amountPaid,
      extrasTotal,
      refundAmount:       overpayment > 0 ? String(overpayment) : "",
      refundReason:       overpayment > 0 ? `Cancellation refund — ${booking.id}` : "",
      disbursementMethod: "",
      disbursementNotes:  "",
      submitting:         false,
      error:              null,
    });
  }

  async function submitCancelBooking(path: "later" | "now" = "later") {
    const m = cancelBookingModal;
    if (!m) return;

    const overpayment  = Math.max(0, m.paidAmount - m.extrasTotal);
    const isAdjustment = overpayment === 0;

    // "now" path: disbursement method is required
    if (path === "now" && !m.disbursementMethod) {
      setCancelBookingModal(prev => prev && { ...prev, error: "Select a disbursement method to cancel and disburse now." });
      return;
    }

    setCancelBookingModal(prev => prev && { ...prev, submitting: true, error: null });

    try {
      await ctxCancelBooking(
        m.bookingRef,
        // Adjustment path: no refund. Overpayment paths: always refund the full overpayment.
        isAdjustment ? null : overpayment,
        m.refundReason.trim() || null,
        // Disbursement args — only for "now" path
        path === "now" ? m.disbursementMethod as PaymentMethod : null,
        path === "now" && m.disbursementNotes.trim() ? m.disbursementNotes.trim() : null,
        path === "now" ? (user?.id ?? null) : null,
      );
      setCancelBookingModal(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Cancellation failed — please try again.";
      setCancelBookingModal(prev => prev && { ...prev, submitting: false, error: msg });
    }
  }

  /** Re-fetch Timeline payment + refund data after a refund action. */
  function refreshTlData(bookingRef: string) {
    setTlLoading(true);
    return Promise.all([
      bookingsService.listRefunds(bookingRef),
      bookingsService.listPayments(bookingRef),
    ]).then(([refunds, payments]) => {
      setTlRefunds(refunds);
      setTlPayments(payments);
    }).catch(err => {
      console.error("[Timeline refresh] Failed:", err);
    }).finally(() => setTlLoading(false));
  }

  async function submitDisburse() {
    const m = disburseModal;
    if (!m) return;
    if (!m.method) {
      setDisburseModal(prev => prev && { ...prev, error: "Disbursement method is required." });
      return;
    }

    setDisburseModal(prev => prev && { ...prev, submitting: true, error: null });

    try {
      // 1. Await RPC + context's internal booking update.
      await ctxDisburseRefund(m.bookingRef, m.refundId, m.amount, m.method, m.notes.trim() || null);

      // 2. Re-fetch refunds + payment history rows so the Timeline lists are current.
      await refreshTlData(m.bookingRef);

      // 3. Sync the Payment Summary tiles. timelineModal is a snapshot set at open
      //    time — it never auto-updates. We need a fresh getBookingByRef call here
      //    because the closured `bookings` value is stale after React re-renders.
      const fresh = await bookingsService.getBookingByRef(m.bookingRef);
      if (fresh) setTimelineModal(fresh);

      // 4. Close last — operator sees updated totals before the modal disappears.
      setDisburseModal(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Disbursement failed — please try again.";
      setDisburseModal(prev => prev && { ...prev, submitting: false, error: msg });
    }
  }

  async function submitDeny() {
    const m = denyModal;
    if (!m) return;

    // Snapshot before mutation so we can roll back on failure.
    const prevTlRefunds = tlRefunds;

    // Optimistic: flip the refund to denied immediately.
    // reason is written to the dedicated column; notes is left untouched.
    setTlRefunds(prev =>
      prev
        ? prev.map(r =>
            r.id !== m.refundId ? r : {
              ...r, status: "denied" as const,
              reason: m.reason.trim() || null,
            }
          )
        : prev
    );

    setDenyModal(prev => prev && { ...prev, submitting: true, error: null });

    try {
      await ctxDenyRefund(m.refundId, m.reason.trim());
      setDenyModal(null);
      refreshTlData(m.bookingRef);   // confirm server state
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Denial failed — please try again.";
      setTlRefunds(prevTlRefunds);   // roll back optimistic flip
      setDenyModal(prev => prev && { ...prev, submitting: false, error: msg });
    }
  }

  function openExtendRoomModal(booking: Booking, room: BookingRoom) {
    setExtendRoomModal({
      bookingRoomId:   room.id,
      bookingRef:      booking.id,
      roomNumber:      room.roomNumber,
      roomId:          room.roomId,
      currentCheckOut: room.checkOutISO ?? "",
      bookingRate:     room.bookingRate,
      nights:          room.nights,
      newCheckOut:     "",
      submitting:      false,
      error:           null,
    });
  }

  async function submitCancelRoom(path: "later" | "now" = "later") {
    const m = cancelRoomModal;
    if (!m) return;

    // ── Pre-submit guards (before setting submitting) ─────────────────
    if (m.currentStatus === "Checked In" && !m.actualCheckOut) {
      setCancelRoomModal(prev => prev && { ...prev, error: "Actual check-out date is required." });
      return;
    }

    const booking = bookings.find(b => b.id === m.bookingRef);
    if (!booking) {
      setCancelRoomModal(prev => prev && { ...prev, error: "Booking not found in local state — please refresh and retry." });
      return;
    }

    // Re-compute overpayment at submit time (same formula as render; guards against
    // state drift if the user navigated away and back while the modal was open).
    const earlyNightsCount = m.currentStatus === "Checked In"
      ? earlyNights(m.scheduledCheckOut, m.actualCheckOut, m.nights) : 0;
    const removedAmount = m.currentStatus === "Confirmed"
      ? m.bookingRate * m.nights
      : earlyNightsCount * m.bookingRate;
    const newTotal     = booking.totalAmount - removedAmount;
    const overpayment  = Math.max(0, booking.amountPaid - newTotal);
    const isAdjustment = overpayment === 0;

    // "now" path: disbursement method is required
    if (path === "now" && !m.disbursementMethod) {
      setCancelRoomModal(prev => prev && { ...prev, error: "Select a disbursement method to cancel and disburse now." });
      return;
    }

    const uiStatus: "Cancelled" | "Checked Out Early" =
      m.currentStatus === "Confirmed" ? "Cancelled" : "Checked Out Early";

    setCancelRoomModal(prev => prev && { ...prev, submitting: true, error: null });

    try {
      await ctxCancelBookingRoom(
        m.bookingRoomId,
        uiStatus,
        m.currentStatus === "Checked In" ? m.actualCheckOut : undefined,
        // Adjustment path: no refund. Overpayment paths: always refund the full overpayment.
        isAdjustment ? undefined : overpayment,
        m.refundReason.trim() || undefined,
        // Disbursement args — only for "now" path
        path === "now" ? m.disbursementMethod as PaymentMethod : undefined,
        path === "now" && m.disbursementNotes.trim() ? m.disbursementNotes.trim() : undefined,
        path === "now" ? (user?.id ?? undefined) : undefined,
      );
      setCancelRoomModal(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Cancellation failed — please try again.";
      setCancelRoomModal(prev => prev && { ...prev, submitting: false, error: msg });
    }
  }

  async function submitExtendRoom() {
    const m = extendRoomModal;
    if (!m) return;
    if (!m.newCheckOut) {
      setExtendRoomModal(prev => prev && { ...prev, error: "New check-out date is required." });
      return;
    }
    if (m.newCheckOut <= m.currentCheckOut) {
      setExtendRoomModal(prev => prev && { ...prev, error: "New check-out must be after current check-out date." });
      return;
    }
    setExtendRoomModal(prev => prev && { ...prev, submitting: true, error: null });
    try {
      ctxExtendBookingRoom(m.bookingRoomId, m.newCheckOut);
      setExtendRoomModal(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setExtendRoomModal(prev => prev && { ...prev, submitting: false, error: msg });
    }
  }

  async function submitBulkCheckin() {
    setBulkCheckinModal(prev => ({ ...prev, status: "submitting", failures: [], errorMessage: null }));
    try {
      const result = await ctxBulkCheckinBookingRooms(
        bulkCheckinModal.roomIds,
        bulkCheckinModal.forceFuture,
      );
      if (result.success) {
        setBulkCheckinSelection(prev => {
          const next = { ...prev };
          if (bulkCheckinModal.bookingId) delete next[bulkCheckinModal.bookingId];
          return next;
        });
        setBulkCheckinModal({ open: false, bookingId: null, roomIds: [], forceFuture: false, status: "idle", failures: [], errorMessage: null });
      } else {
        setBulkCheckinModal(prev => ({ ...prev, status: "soft-failure", failures: result.failures }));
      }
    } catch (err) {
      setBulkCheckinModal(prev => ({
        ...prev,
        status: "hard-error",
        errorMessage: err instanceof Error ? err.message : String(err),
      }));
    }
  }

  // ── Additional guests handlers ──────────────────────────────

  /** Append a blank guest row. Also bumps totalGuests if needed. */
  function addAdditionalGuest() {
    setForm(prev => {
      const next = [...prev.additionalGuests, { name: "", nationality: "" }];
      return {
        ...prev,
        additionalGuests: next,
        // auto-bump the count so it's always ≥ 1 (primary) + named extras
        totalGuests: Math.max(prev.totalGuests, next.length + 1),
      };
    });
  }

  /** Update a single field on one additional-guest row. */
  function updateAdditionalGuest(
    index: number,
    field: keyof AdditionalGuest,
    value: string
  ) {
    setForm(prev => ({
      ...prev,
      additionalGuests: prev.additionalGuests.map((g, i) =>
        i === index ? { ...g, [field]: value } : g
      ),
    }));
  }

  /** Remove an additional-guest row. */
  function removeAdditionalGuest(index: number) {
    setForm(prev => ({
      ...prev,
      additionalGuests: prev.additionalGuests.filter((_, i) => i !== index),
    }));
  }

  // ── Validation ─────────────────────────────────────────────
  function validate(): boolean {
    const e: FormErrors = {};
    if (!form.guest.trim()) e.guest = "Guest name is required.";
    if (form.email.trim()) {
      const em  = form.email.trim();
      const at  = em.indexOf("@");
      const dot = em.lastIndexOf(".");
      if (at < 1 || dot < at + 2 || dot === em.length - 1)
        e.email = "Invalid email format.";
    }
    const rowErrors: NonNullable<FormErrors["rooms"]> = {};
    // BK-1915 — status-at-birth guard: a booking cannot be BORN Checked In
    // with a future check-in (the Check In button's date restriction was
    // bypassed by setting the status at creation; room went occupied for a
    // guest not present). Back-dated check-ins stay allowed (late entry).
    const todayISO = localTodayISO();
    for (const r of form.rooms) {
      const re: NonNullable<FormErrors["rooms"]>[string] = {};
      if (!r.room.trim())  re.room     = "Room number is required.";
      if (!r.checkIn)      re.checkIn  = "Check-in date is required.";
      if (!r.checkOut)     re.checkOut = "Check-out date is required.";
      if (r.checkIn && r.checkOut && calcNights(r.checkIn, r.checkOut) <= 0)
        re.checkOut = "Check-out must be after check-in.";
      if (form.status === "Checked In" && r.checkIn && r.checkIn > todayISO)
        re.checkIn = "Check-in date is in the future — save as Confirmed, or correct the date for a walk-in.";
      if (Object.keys(re).length > 0) rowErrors[r.id] = re;
    }
    if (Object.keys(rowErrors).length > 0) e.rooms = rowErrors;
    setErrors(e);
    return !e.guest && !e.email && !e.rooms;
  }

  // ── Submit ─────────────────────────────────────────────────
  // floorConfirmed: set only when an admin has confirmed the below-minimum-rate
  // prompt, so the re-entry skips the guard. The form passes only the event, so
  // it always starts false.
  async function handleSubmit(e: React.FormEvent | null, floorConfirmed = false) {
    e?.preventDefault();
    if (submitting) return;   // re-entry guard — Enter key bypasses the disabled button
    setSubmitError("");       // each attempt starts clean; blocks below set their own banner
    if (!validate()) return;

    // Validate pending documents — each must have both type and file, or be empty
    const incompleteDoc = pendingDocs.find(d => (d.docType && !d.file) || (!d.docType && d.file));
    if (incompleteDoc) {
      setPendingDocError(
        !incompleteDoc.docType
          ? "Please select a document type for each added document."
          : "Please select a file for each added document."
      );
      return;
    }
    setPendingDocError("");

    // ── Layer B: double-booking guard (per-row) ───────────────
    // Re-check against the live bookings array right before we commit.
    let layerBConflict = false;
    const layerBErrors: NonNullable<FormErrors["rooms"]> = {};
    for (const r of form.rooms) {
      if (!r.room.trim()) continue;
      const extConflict = findRoomConflict(bookings, r.room.trim(), r.checkIn, r.checkOut);
      if (extConflict) {
        console.warn(
          `[handleSubmit] double-booking blocked — room ${r.room} conflicts with` +
          ` booking ${extConflict.id} (${extConflict.checkIn} – ${extConflict.checkOut})`
        );
        layerBErrors[r.id] = { room: `Room ${r.room} is unavailable (conflicts with booking ${extConflict.id}).` };
        layerBConflict = true;
        continue;
      }
      const dupConflict = form.rooms.find(other =>
        other.id !== r.id &&
        other.room.trim() !== "" &&
        other.room.trim() === r.room.trim() &&
        bookingDatesOverlap(other.checkIn, other.checkOut, r.checkIn, r.checkOut)
      );
      if (dupConflict) {
        layerBErrors[r.id] = { room: `Room ${r.room} is already added for overlapping dates in this booking.` };
        layerBConflict = true;
      }
    }
    if (layerBConflict) {
      setErrors(prev => ({ ...prev, rooms: { ...prev.rooms, ...layerBErrors } }));
      return;
    }
    // ─────────────────────────────────────────────────────────

    // ── Minimum-rate floor guard (per category) ───────────────
    // A category with minRate === null has no floor (existing behaviour).
    // Staff are blocked; admins get a confirm and may proceed (warn-and-allow,
    // nothing is recorded). Every violating room is collected so the operator
    // sees all of them at once rather than fixing one per attempt.
    const floorViolations = findFloorViolations(
      form.rooms.map(r => {
        const roomNo = r.room.trim();
        // Mirror the same rate fallback the create payload uses below.
        const fixed  = parseFloat(r.fixedRate)   || getCategoryPrice(
          rooms.find(x => x.roomNumber === roomNo)?.category?.toLowerCase() ?? "", categories) || 0;
        return { rowId: r.id, roomNumber: roomNo, rate: parseFloat(r.bookingRate) || fixed };
      }),
      rooms,
      categories,
    );

    if (floorViolations.length > 0) {
      if (!isAdmin) {
        // Inline error under each offending rate input…
        const floorErrors: NonNullable<FormErrors["rooms"]> = {};
        for (const v of floorViolations) {
          floorErrors[v.rowId] = { bookingRate: floorErrorMessage(v) };
        }
        setErrors(prev => ({ ...prev, rooms: { ...prev.rooms, ...floorErrors } }));
        // …plus a form-level banner at the click point listing every violation,
        // and take the user to the first offending field. The button itself is
        // never disabled by this block — submitting was not set yet.
        setSubmitError(floorBannerMessage(floorViolations, "book"));
        focusRateInput("rate-input-", floorViolations[0].rowId);
        return;
      }
      if (!floorConfirmed) {
        setConfirm({
          title:        floorConfirmTitle(floorViolations),
          message:      `${floorConfirmDetail(floorViolations)} Book below minimum?`,
          confirmLabel: "Book anyway",
          tone:         "warning",
          // Return the promise so the dialog stays busy until creation finishes;
          // the ConfirmDialog wrapper clears `confirm` in its finally block.
          onConfirm: () => handleSubmit(null, true),
        });
        return;
      }
    }
    // ─────────────────────────────────────────────────────────

    // Strip empty rows from additionalGuests before saving
    const cleanedExtras = form.additionalGuests
      .filter(g => g.name.trim() !== "")
      .map(g => ({ name: g.name.trim(), nationality: g.nationality.trim() }));

    const newInput: CreateBookingInput = {
      id:           `BK-${nextBookingId}`,
      primaryGuest: {
        name:  form.guest.trim(),
        phone: form.phone.trim() || "—",
        email: form.email.trim() || undefined,
      },
      additionalGuests: cleanedExtras,
      // Ensure count is never less than actual named guests + primary
      totalGuests:      Math.max(form.totalGuests, cleanedExtras.length + 1),
      rooms: form.rooms.map(r => {
        const info    = rooms.find(x => x.roomNumber === r.room.trim());
        const n       = rowNights(r);
        const fixed   = parseFloat(r.fixedRate)  || getCategoryPrice(info?.category?.toLowerCase() ?? "", categories) || 0;
        const booking = parseFloat(r.bookingRate) || fixed;
        return {
          roomNumber:   r.room.trim(),
          roomCategory: info?.category ?? "Unknown",
          fixedRate:    fixed,
          bookingRate:  booking,
          checkIn:      r.checkIn,
          checkOut:     r.checkOut,
          nights:       n,
        };
      }),
      totalAmount:      grandTotal,
      amountPaid:       amountPaidNum,
      amountPaidMethod: bookingPayMethod,
      status:           form.status,
      bookedByEmployeeId: form.bookedByEmployeeId || null,
    };

    // Persist — AWAIT the DB outcome. On rejection the context has already
    // rolled back its optimistic insert; we keep the form open and show the
    // real reason (e.g. "Room 306 is unavailable … covers 2026-08-03 – 2026-08-06")
    // instead of a phantom success.
    setSubmitting(true);
    setSubmitError("");
    try {
      await createBooking(newInput);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Booking could not be created — please try again.");
      setSubmitting(false);
      return;
    }
    setSubmitting(false);

    const guestSummary = cleanedExtras.length > 0
      ? ` · ${newInput.totalGuests} guests total`
      : "";
    const paymentSummary = amountPaidNum > 0
      ? ` · ৳${amountPaidNum.toLocaleString()} paid`
      : " · payment pending";
    const roomsSummary = newInput.rooms.length === 1
      ? `Room ${newInput.rooms[0].roomNumber}`
      : `${newInput.rooms.length} rooms (${newInput.rooms.map(r => r.roomNumber).join(", ")})`;
    const reservedVerb = newInput.rooms.length === 1 ? "is" : "are";

    // ── Upload staged documents (if any) ───────────────────────
    const docsToUpload = pendingDocs.filter(d => d.docType && d.file);
    if (docsToUpload.length > 0) {
      const bookingRef = newInput.id;
      let uploadFailed = false;

      // Sequential uploads so each can be individually diagnosed in console
      for (const pd of docsToUpload) {
        try {
          await uploadDocument(
            bookingRef,
            pd.file!,
            pd.docType,
            pd.note || null,
            user?.id ?? null,
          );
          console.log(`[BookingsClient] pending doc uploaded → booking_ref=${bookingRef}, type=${pd.docType}`);
        } catch (err) {
          uploadFailed = true;
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[BookingsClient] pending doc upload failed →`,
            `\n  booking_ref: ${bookingRef}`,
            `\n  docType:     ${pd.docType}`,
            `\n  fileName:    ${pd.file!.name}`,
            `\n  error:       ${msg}`,
          );
        }
      }

      if (uploadFailed) {
        setSuccessMsg(
          `Booking ${newInput.id} created for ${newInput.primaryGuest.name}${guestSummary}${paymentSummary} · ${roomsSummary} ${reservedVerb} now Reserved — ⚠️ Document upload failed. You can upload documents later from the Documents button.`
        );
      } else {
        setSuccessMsg(
          `Booking ${newInput.id} created for ${newInput.primaryGuest.name}${guestSummary}${paymentSummary} · ${roomsSummary} ${reservedVerb} now Reserved`
        );
      }
    } else {
      setSuccessMsg(
        `Booking ${newInput.id} created for ${newInput.primaryGuest.name}${guestSummary}${paymentSummary} · ${roomsSummary} ${reservedVerb} now Reserved`
      );
    }

    setPendingDocs([]);
    setPendingDocError("");
    setForm({ ...EMPTY_FORM, rooms: [makeEmptyRoomRow()] });
    setGuestsDraft(null);
    setBlocks([]);
    setBlockDialog(null);
    setBookingPayMethod("cash");
    setErrors({});
    setFormOpen(false);
    setActiveFilter("All");
    setSearchQuery("");
    setDateFrom(dateOffsetISO(-7));
    setDateTo(dateOffsetISO(30));
    setDateFilterActive(true);
  }

  function handleCancel() {
    setForm({
      ...EMPTY_FORM,
      rooms: initialRoom ? [{ ...makeEmptyRoomRow(), room: initialRoom }] : [makeEmptyRoomRow()],
    });
    setGuestsDraft(null);
    setBlocks([]);
    setBlockDialog(null);
    setBookingPayMethod("cash");
    setErrors({});
    setPendingDocs([]);
    setPendingDocError("");
    setSubmitError("");
    setSubmitting(false);
    setFormOpen(false);
  }

  // ── Pending-doc helpers (Create Booking form) ───────────────

  function addPendingDoc() {
    setPendingDocs(prev => [
      ...prev,
      { id: crypto.randomUUID(), docType: "", file: null, note: "" },
    ]);
  }

  function updatePendingDoc(id: string, field: keyof Omit<PendingDoc, "id" | "file">, value: string) {
    setPendingDocs(prev =>
      prev.map(d => d.id === id ? { ...d, [field]: value } : d)
    );
  }

  function handlePendingFileChange(id: string, e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    setPendingDocs(prev =>
      prev.map(d => d.id === id ? { ...d, file } : d)
    );
  }

  function removePendingDoc(id: string) {
    setPendingDocs(prev => prev.filter(d => d.id !== id));
  }

  // ── Payment modal handlers ──────────────────────────────────

  function openPayModal(booking: Booking) {
    // Guard: read live status + current role and block before even opening
    const liveStatus    = bookings.find(b => b.id === booking.id)?.status ?? booking.status;
    const currentRole   = role;
    const canAddPayment = currentRole === "admin" || liveStatus === "Checked In";

    if (!canAddPayment) {
      console.log("[recordPayment] blocked before check-in", {
        bookingId: booking.id,
        liveStatus,
        currentRole,
      });
      return;
    }
    setPayModal(booking);
    setPayAmount("");
    setPayError("");
    setPayMethod("cash");
  }

  function closePayModal() {
    setPayModal(null);
    setPayAmount("");
    setPayError("");
    setPayMethod("cash");
  }

  // ── Workflow action handler ─────────────────────────────────
  /**
   * Called whenever the "Check In" or "Check Out" button is clicked.
   * "Check Out" always opens the checkout confirmation modal — no checkout
   * can ever happen without the operator reviewing the billing summary first.
   * Check In passes straight through.
   */
  function handleWorkflowAction(booking: Booking, nextStatus: BookingStatus, confirmed = false) {
    if (nextStatus === "Checked Out") {
      setCheckoutConfirm(booking);
      setCheckoutOpenedAt(new Date());   // stamp "actual checkout time" for timing panel
      setCheckoutDepartISO(localTodayISO());   // departure defaults to today (local)
      setChargeType(""); setChargeAmount(""); setChargeNote(""); setChargeError("");
      setShowModalPay(false); setModalPayAmt(""); setModalPayError("");
      setOverrideReason(""); setOverrideError("");
      setMoreDiscountAmt(""); setMoreDiscountReason(""); setDiscountError("");
      setShowChargeSection(false); setShowDiscountSection(false);   // collapsed every open
      setCheckoutPayMethod("cash");
    } else {
      if (!confirmed) {
        setConfirm({
          title: "Check in",
          message: `Check in ${booking.id}?`,
          confirmLabel: "Check in",
          tone: "normal",
          onConfirm: () => handleWorkflowAction(booking, nextStatus, true),
        });
        return;
      }
      void (async () => {
        const result = await changeBookingStatus(booking.id, nextStatus);
        if (nextStatus === "Checked In" && result) {
          const skippedNote = result.skipped.length > 0
            ? ` · ${result.skipped.length} room${result.skipped.length !== 1 ? "s" : ""} remain scheduled (${result.skipped.map(s => `${s.roomNumber}: ${formatDate(s.checkInDate)}`).join(", ")})`
            : "";
          setSuccessMsg(
            `${booking.id}: ${result.checkedInCount} room${result.checkedInCount !== 1 ? "s" : ""} checked in${skippedNote}`
          );
        }
      })();
    }
  }

  // ── Checkout confirmation modal handlers ───────────────────
  function closeCheckoutConfirm() {
    setCheckoutConfirm(null);
    setCheckoutOpenedAt(null);
    setCheckoutDepartISO("");
    setChargeType(""); setChargeAmount(""); setChargeNote(""); setChargeError("");
    setShowModalPay(false); setModalPayAmt(""); setModalPayError("");
    setOverrideReason(""); setOverrideError("");
    setMoreDiscountAmt(""); setMoreDiscountReason(""); setDiscountError("");
    setWaiveDeduction(false); setWaiveReason(""); setWaiveError("");
    setShowChargeSection(false); setShowDiscountSection(false);
    setCheckoutPayMethod("cash");
  }

  /** Collapse + CLEAR the charge section — a hidden value must never submit. */
  function collapseChargeSection() {
    setShowChargeSection(false);
    setChargeType(""); setChargeAmount(""); setChargeNote(""); setChargeError("");
  }

  /** Collapse + CLEAR the discount section — same rule. */
  function collapseDiscountSection() {
    setShowDiscountSection(false);
    setMoreDiscountAmt(""); setMoreDiscountReason(""); setDiscountError("");
  }

  /**
   * Validates extra charge fields; returns formatted reason string or null.
   * Returns undefined (not null) when validation fails — callers check for undefined.
   */
  function validateAndBuildCharge(): { amount: number; reason: string | null } | undefined {
    const amt = parseFloat(chargeAmount) || 0;
    if (chargeType && amt <= 0) {
      setChargeError("Enter a valid charge amount greater than ৳0.");
      return undefined;
    }
    if (chargeType === "Other" && !chargeNote.trim()) {
      setChargeError("Description is required when charge type is 'Other'.");
      return undefined;
    }
    return { amount: amt, reason: formatChargeReason(chargeType, chargeNote) };
  }

  /**
   * BK-1820 fix 3 — folds the "charge the unused night(s)" toggle into the
   * extra charge. The server still deducts the unused nights (early-checkout
   * clamp); this charge adds them back, so an extension night the hotel
   * agreed to charge is not silently refunded. Reason is MANDATORY — it is
   * the sole record of why the deduction was overridden. No schema change:
   * the amount rides the pre-RPC extra-charge write, so the RPC's refund
   * maths and the balance guard both see it.
   * Returns undefined (sets waiveError) when the reason is missing.
   */
  function applyWaiveToCharge(
    charge: { amount: number; reason: string | null },
    earlyDeductionAmt: number,
  ): { amount: number; reason: string | null } | undefined {
    if (!waiveDeduction || earlyDeductionAmt <= 0) return charge;
    if (!waiveReason.trim()) {
      setWaiveError("A reason is required to charge the unused night(s) — record why the guest still pays for them.");
      return undefined;
    }
    const waiveLine = `Unused night(s) charged — ${waiveReason.trim()}`;
    return {
      amount: charge.amount + earlyDeductionAmt,
      reason: charge.reason ? `${charge.reason} | ${waiveLine}` : waiveLine,
    };
  }

  /**
   * Validates "More Discount" inputs.
   * remainingAfterPayment = totalAmount + extraChargeAmt − earlyDeductionAmt − amountPaid
   * Returns { amount } on success, undefined on validation failure (sets discountError).
   */
  function validateAndBuildDiscount(
    billableTotal: number,
  ): { amount: number } | undefined {
    const amt = parseFloat(moreDiscountAmt) || 0;
    if (amt < 0) {
      setDiscountError("Discount amount cannot be negative.");
      return undefined;
    }
    if (amt > 0 && amt > billableTotal) {
      setDiscountError(
        `Discount cannot exceed the billable total of ৳${billableTotal.toLocaleString()}.`
      );
      return undefined;
    }
    return { amount: amt };
  }

  /**
   * Confirms normal checkout (finalPayable ≤ 0).
   * Stores extra charges if present, then changes status to Checked Out.
   */
  async function handleConfirmCheckout(confirmed = false) {
    if (!checkoutConfirm) return;
    const charge = validateAndBuildCharge();
    if (charge === undefined) return;
    // Staff-picked departure date drives BOTH the deduction preview and the
    // RPC's p_actual_checkout_date — no more UTC toISOString() press-day stamp.
    const actualDateISO = checkoutDepartISO || localTodayISO();
    const { totalDays: earlyDays, totalAmt: earlyDeductionAmt } =
      calcBookingLevelDeductions(checkoutConfirm.rooms ?? [], isoAtNoon(actualDateISO));
    const effCharge = applyWaiveToCharge(charge, earlyDeductionAmt);
    if (effCharge === undefined) return;
    const billableTotal         = checkoutConfirm.totalAmount + effCharge.amount - earlyDeductionAmt;
    const remainingAfterPayment = billableTotal - liveAmountPaid;
    const discount = validateAndBuildDiscount(billableTotal);
    if (discount === undefined) return;
    const finalPayableBeforeCapture = remainingAfterPayment - discount.amount;

    // Capture modal state before closeCheckoutConfirm() wipes it.
    const bookingId      = checkoutConfirm.id;
    const guestName      = checkoutConfirm.guestName;
    const roomNumber     = checkoutConfirm.roomNumber;
    const activeRoomCount = (checkoutConfirm.rooms?.filter(
      r => r.status === "Checked In" || r.status === "Confirmed"
    ) ?? []).length;
    const capturedPayAmt = parseFloat(modalPayAmt) || 0;
    const capturedMethod = checkoutPayMethod;

    // Defensive guard — JSX disabled={isOverpayment} should block this, but hard-stop here too.
    if (capturedPayAmt > Math.max(0, finalPayableBeforeCapture)) {
      setModalPayError(
        `Payment amount exceeds outstanding balance of ৳${finalPayableBeforeCapture.toLocaleString()}. Adjust amount or increase discount.`
      );
      return;
    }

    const finalPayable = finalPayableBeforeCapture - capturedPayAmt;

    if (finalPayable > 0) {
      setOverrideError("There is an outstanding balance. Admin override is required to proceed.");
      return;
    }
    if (!confirmed) {
      setConfirm({
        title: "Confirm check-out",
        message: `Check out ${bookingId}?`,
        confirmLabel: "Check out",
        tone: "normal",
        onConfirm: () => handleConfirmCheckout(true),
      });
      return;
    }
    // ── Payment FIRST (2026-09-19, BK-1713) ──────────────────────────────
    // Recorded BEFORE the checkout RPC so the server-side balance guard sees
    // it — previously recorded after, so a discount+payment combination that
    // settled the bill on screen still raised "outstanding balance" (the
    // guard saw the discount, an RPC parameter, but not the pending payment).
    // Mirrors the checkoutWithOverride persist-before-RPC pattern. If
    // checkout then fails, the payment STAYS recorded — the money was
    // physically collected — and the pay fields are cleared so a retry
    // cannot re-charge.
    if (capturedPayAmt > 0) {
      const paid = await recordPayment(bookingId, capturedPayAmt, capturedMethod, "admin");
      if (!paid) {
        setModalPayError("Could not record the payment — nothing was charged and checkout was not attempted. Please try again.");
        return;
      }
      setModalPayAmt("");
      setShowModalPay(false);
    }
    try {
      await checkoutNormal(
        bookingId,
        effCharge.amount,
        effCharge.reason,
        actualDateISO,
        discount.amount,
        moreDiscountReason.trim() || null,
        capturedMethod,
      );
    } catch (err) {
      // Server-side balance guard (or any RPC failure): state already rolled
      // back in HotelContext — keep the modal open and show why. If a
      // payment was recorded above it STAYS recorded — say so, or the desk
      // re-enters it and double-charges on retry.
      const msg = err instanceof Error ? err.message : "Check-out failed — please try again.";
      setOverrideError(capturedPayAmt > 0
        ? `Payment of ৳${capturedPayAmt.toLocaleString()} was recorded. Checkout did not complete: ${msg} The balance now includes the payment — confirm again to retry (do not re-enter the payment).`
        : msg);
      return;
    }
    setSuccessMsg(
      activeRoomCount <= 1
        ? `${guestName} checked out · Room ${roomNumber} is now Available.`
        : `${guestName} checked out · ${activeRoomCount} rooms are now Available.`
    );
    // Auto-open invoice in new tab. Fires within the same user-gesture microtask after a
    // short Supabase await — not blocked by Chrome's popup blocker.
    window.open(`/bookings/${bookingId}/invoice`, "_blank");
    closeCheckoutConfirm();
  }

  async function handleAdminOverride(confirmed = false) {
    if (!checkoutConfirm) return;
    if (!isAdmin) {
      setOverrideError("Only admins can use this override.");
      return;
    }
    // The reason is the sole record of why the balance was released —
    // never optional (the old "No reason provided" fallback is gone).
    if (!overrideReason.trim()) {
      setOverrideError("An override reason is required — record why the outstanding balance is being released.");
      return;
    }
    const charge = validateAndBuildCharge();
    if (charge === undefined) return;
    // Same picked-date basis as handleConfirmCheckout.
    const actualDateISO = checkoutDepartISO || localTodayISO();
    const { totalDays: earlyDays, totalAmt: earlyDeductionAmt } =
      calcBookingLevelDeductions(checkoutConfirm.rooms ?? [], isoAtNoon(actualDateISO));
    const effCharge = applyWaiveToCharge(charge, earlyDeductionAmt);
    if (effCharge === undefined) return;
    const billableTotal         = checkoutConfirm.totalAmount + effCharge.amount - earlyDeductionAmt;
    const remainingAfterPayment = billableTotal - liveAmountPaid;
    const discount = validateAndBuildDiscount(billableTotal);
    if (discount === undefined) return;
    const finalPayableBeforeCapture = remainingAfterPayment - discount.amount;

    // Capture modal state before closeCheckoutConfirm() wipes it.
    const bookingId      = checkoutConfirm.id;
    const guestName      = checkoutConfirm.guestName;
    const capturedPayAmt = parseFloat(modalPayAmt) || 0;
    const capturedMethod = checkoutPayMethod;

    // Defensive guard — JSX disabled={!isAdmin || isOverpayment} should block this, but hard-stop here too.
    if (capturedPayAmt > Math.max(0, finalPayableBeforeCapture)) {
      setModalPayError(
        `Payment amount exceeds outstanding balance of ৳${finalPayableBeforeCapture.toLocaleString()}. Adjust amount or increase discount.`
      );
      return;
    }

    const finalPayable = finalPayableBeforeCapture - capturedPayAmt;

    if (!confirmed) {
      setConfirm({
        title: "Confirm check-out",
        message: `Check out with ৳${finalPayable.toLocaleString()} still due?`,
        confirmLabel: "Check out",
        tone: "warning",
        onConfirm: () => handleAdminOverride(true),
      });
      return;
    }

    // ── Payment FIRST (2026-09-19, BK-1713) ──────────────────────────────
    // Recorded BEFORE the checkout RPC so the server-side balance guard sees
    // it — previously recorded after, so a discount+payment combination that
    // settled the bill on screen still raised "outstanding balance" (the
    // guard saw the discount, an RPC parameter, but not the pending payment).
    // Mirrors the checkoutWithOverride persist-before-RPC pattern. If
    // checkout then fails, the payment STAYS recorded — the money was
    // physically collected — and the pay fields are cleared so a retry
    // cannot re-charge.
    if (capturedPayAmt > 0) {
      const paid = await recordPayment(bookingId, capturedPayAmt, capturedMethod, "admin");
      if (!paid) {
        setModalPayError("Could not record the payment — nothing was charged and checkout was not attempted. Please try again.");
        return;
      }
      setModalPayAmt("");
      setShowModalPay(false);
    }
    try {
      await checkoutWithOverride(
        bookingId,
        overrideReason,
        effCharge.amount,
        effCharge.reason,
        actualDateISO,
        discount.amount,
        moreDiscountReason.trim() || null,
        capturedMethod,
      );
    } catch (err) {
      const oMsg = err instanceof Error ? err.message : "Override check-out failed — please try again.";
      setOverrideError(capturedPayAmt > 0
        ? `Payment of ৳${capturedPayAmt.toLocaleString()} was recorded. Checkout did not complete: ${oMsg} The balance now includes the payment — confirm again to retry (do not re-enter the payment).`
        : oMsg);
      return;
    }

    setSuccessMsg(
      `Admin override: ${guestName} checked out with ৳${finalPayable.toLocaleString()} still outstanding.`
    );
    // Auto-open invoice in new tab (same rationale as handleConfirmCheckout above).
    window.open(`/bookings/${bookingId}/invoice`, "_blank");
    closeCheckoutConfirm();
  }

  // ── Document modal handlers ─────────────────────────────────

  async function openDocsModal(booking: Booking) {
    setDocsModal(booking);
    setDocsList([]);
    setDocsLoading(true);
    setDocsError("");
    setDocType(""); setDocFile(null); setDocNote(""); setDocUploadError("");
    try {
      const docs = await getDocuments(booking.id);
      setDocsList(docs);
    } catch (err) {
      // Surface the full error message from the service (includes Supabase details)
      const msg = err instanceof Error ? err.message : String(err);
      setDocsError(msg || "Could not load documents.");
    } finally {
      setDocsLoading(false);
    }
  }

  function closeDocsModal() {
    setDocsModal(null);
    setDocsList([]);
    setDocsLoading(false);
    setDocsError("");
    setDocType(""); setDocFile(null); setDocNote(""); setDocUploadError("");
  }

  async function handleDocUpload() {
    if (!docsModal) return;
    if (!docType) { setDocUploadError("Select a document type."); return; }
    if (!docFile)  { setDocUploadError("Select a file to upload."); return; }

    setDocUploading(true);
    setDocUploadError("");
    try {
      const newDoc = await uploadDocument(
        docsModal.id, docFile, docType, docNote || null, user?.id ?? null,
      );
      setDocsList(prev => [newDoc, ...prev]);
      setDocType(""); setDocFile(null); setDocNote("");
      setSuccessMsg(`Document uploaded for ${docsModal.guestName} · ${docsModal.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDocUploadError(msg || "Upload failed. Please try again.");
    } finally {
      setDocUploading(false);
    }
  }

  async function handleDocDelete(docId: string, storagePath: string) {
    try {
      await deleteDocument(docId, storagePath);
      setDocsList(prev => prev.filter(d => d.id !== docId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setDocsError(msg || "Could not delete document.");
    }
  }

  function handleDocFileChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0] ?? null;
    if (!file) { setDocFile(null); return; }
    if (!ALLOWED_MIME_TYPES.includes(file.type)) {
      setDocUploadError(`Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS_LABEL}`);
      e.target.value = "";
      return;
    }
    setDocUploadError("");
    setDocFile(file);
  }

  // ── Payment modal handlers ──────────────────────────────────

  function handlePaySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!payModal) return;

    // ── Hard payment guard ────────────────────────────────────────
    // Always look up the booking from the LIVE state — never trust the
    // modal snapshot which may have been opened before a status change.
    const liveBooking   = bookings.find(b => b.id === payModal.id);
    const liveStatus    = liveBooking?.status ?? payModal.status;
    const currentRole   = role;   // "admin" | "staff" | null — from useAuth()
    const canAddPayment = currentRole === "admin" || liveStatus === "Checked In";

    if (!canAddPayment) {
      console.log("[recordPayment] blocked before check-in", {
        bookingId: payModal.id,
        liveStatus,
        currentRole,
      });
      setPayError("Payment can only be added after check-in.");
      return;
    }
    // ─────────────────────────────────────────────────────────────

    const amount = parseFloat(payAmount);
    const due    = calcTrueDue(payModal);

    if (!payAmount.trim() || isNaN(amount) || amount <= 0) {
      setPayError("Please enter a valid payment amount greater than ৳0.");
      return;
    }
    if (amount > due) {
      setPayError(
        `Amount cannot exceed the outstanding balance of ৳${due.toLocaleString()}. ` +
        `Enter ৳${due.toLocaleString()} or less.`
      );
      return;
    }

    recordPayment(payModal.id, amount, payMethod, currentRole ?? "staff");
    setSuccessMsg(
      `Payment of ৳${amount.toLocaleString()} recorded for booking ${payModal.id} · ` +
      `৳${(payModal.amountPaid + amount).toLocaleString()} now paid of ৳${payModal.totalAmount.toLocaleString()}`
    );
    closePayModal();
  }

  // ── Edit confirmation helpers ──────────────────────────────

  /** Returns true when any field that warrants a risky-change review step is changing. */
  function isRiskyEdit(changes: import("@/services/bookingsService").UpdateBookingPayload): boolean {
    if (!changes.rooms || changes.rooms.length === 0) return false;
    // Any per-room change to room number, dates, or rate triggers the review step.
    return changes.rooms.some(rc => true);  // all room changes are considered risky
  }

  function handleConfirmCancel() {
    setConfirmDiffs(null);
    setPendingChanges(null);
  }

  function handleConfirmSubmit() {
    if (!editTarget || !pendingChanges) return;
    setEditSaving(true);
    updateBooking(editTarget.id, pendingChanges, editTarget);
    setConfirmDiffs(null);
    setPendingChanges(null);
    handleEditCancel();
  }

  // ── Edit booking handlers ──────────────────────────────────

  /** Append a blank additional-guest row in the edit form. */
  function addEditGuest() {
    setEditForm(prev => {
      const next = [...prev.additionalGuests, { name: "", nationality: "" }];
      return {
        ...prev,
        additionalGuests: next,
        totalGuests: Math.max(prev.totalGuests, next.length + 1),
      };
    });
  }

  /** Update a field on one additional-guest row in the edit form. */
  function updateEditGuest(index: number, field: keyof AdditionalGuest, value: string) {
    setEditForm(prev => ({
      ...prev,
      additionalGuests: prev.additionalGuests.map((g, i) =>
        i === index ? { ...g, [field]: value } : g
      ),
    }));
  }

  /** Remove an additional-guest row from the edit form. */
  function removeEditGuest(index: number) {
    setEditForm(prev => ({
      ...prev,
      additionalGuests: prev.additionalGuests.filter((_, i) => i !== index),
    }));
  }

  function validateEdit(): boolean {
    const e: EditFormErrors = {};

    if (!editForm.guestName.trim()) e.guestName = "Guest name is required.";
    if (editForm.email.trim() && !/^.+@.+\..+$/.test(editForm.email.trim()))
      e.email = "Enter a valid email address.";

    const rowErrors: NonNullable<EditFormErrors["rooms"]> = {};
    for (const r of editForm.rooms) {
      if (r.locked) continue;   // locked rows are display-only, skip validation
      const re: { room?: string; checkIn?: string; checkOut?: string; bookingRate?: string } = {};
      if (!r.room.trim()) {
        re.room = "Room number is required.";
      } else if (!rooms.some(hr => hr.roomNumber === r.room.trim())) {
        re.room = `Room ${r.room.trim()} does not exist.`;
      }
      if (!r.checkIn)      re.checkIn  = "Check-in date is required.";
      if (!r.checkOut)     re.checkOut = "Check-out date is required.";
      if (r.checkIn && r.checkOut && calcNights(r.checkIn, r.checkOut) <= 0)
        re.checkOut = "Check-out must be after check-in.";
      const rate = parseFloat(r.bookingRate);
      if (isNaN(rate) || rate <= 0) re.bookingRate = "Rate must be greater than 0.";
      if (Object.keys(re).length > 0) rowErrors[r.id] = re;
    }
    if (Object.keys(rowErrors).length > 0) e.rooms = rowErrors;

    setEditErrors(e);
    return !e.guestName && !e.email && !e.rooms;
  }

  // floorConfirmed: set only when an admin has confirmed the below-minimum-rate
  // prompt. The Save button calls this as handleEditSubmit() with no args, so a
  // click event can never be read as the flag.
  function handleEditSubmit(floorConfirmed = false) {
    if (!editTarget) return;
    if (!validateEdit()) return;
    if (!editHasChanges) { handleEditCancel(); return; }

    // ── Minimum-rate floor guard (same rule as create) ────────
    // Locked rows are display-only and never submitted, so they're excluded.
    // validateEdit() has already rejected NaN / rate <= 0 above, and the edit
    // payload writes parseFloat(r.bookingRate) — so that's the rate we check.
    const editFloorViolations = findFloorViolations(
      editForm.rooms
        .filter(r => !r.locked)
        .map(r => ({ rowId: r.id, roomNumber: r.room.trim(), rate: parseFloat(r.bookingRate) })),
      rooms,
      categories,
    );

    if (editFloorViolations.length > 0) {
      if (!isAdmin) {
        // Inline error per offending row + a modal-level _form banner near the
        // Save button (same pattern the partial-paid guard uses), and focus
        // the first offending rate input. Save button is never disabled here.
        const floorErrors: NonNullable<EditFormErrors["rooms"]> = {};
        for (const v of editFloorViolations) {
          floorErrors[v.rowId] = { bookingRate: floorErrorMessage(v) };
        }
        setEditErrors(prev => ({
          ...prev,
          rooms: { ...prev.rooms, ...floorErrors },
          _form: floorBannerMessage(editFloorViolations, "save"),
        }));
        focusRateInput("edit-rate-input-", editFloorViolations[0].rowId);
        return;
      }
      if (!floorConfirmed) {
        setConfirm({
          title:        floorConfirmTitle(editFloorViolations),
          message:      `${floorConfirmDetail(editFloorViolations)} Save below minimum?`,
          confirmLabel: "Save anyway",
          tone:         "warning",
          onConfirm: () => { handleEditSubmit(true); },
        });
        return;
      }
    }
    // ─────────────────────────────────────────────────────────

    const changes: import("@/services/bookingsService").UpdateBookingPayload = {};

    // ── Booking-level diffs ───────────────────────────────────
    if (editForm.guestName !== editTarget.guestName)
      changes.guestName = editForm.guestName.trim();

    if (editForm.phone !== (editTarget.phone ?? ""))
      changes.phone = editForm.phone.trim();

    if (editForm.email.trim() !== "" && editForm.email !== (editTarget.email ?? ""))
      changes.email = editForm.email.trim();

    if (editForm.totalGuests !== editTarget.totalGuests)
      changes.totalGuests = editForm.totalGuests;

    const cleanedExtras = editForm.additionalGuests
      .filter(g => g.name.trim() !== "")
      .map(g => ({ name: g.name.trim(), nationality: g.nationality.trim() }));
    if (JSON.stringify(cleanedExtras) !== JSON.stringify(editTarget.additionalGuests ?? []))
      changes.additionalGuests = cleanedExtras;

    // ── Per-room diffs ────────────────────────────────────────
    const roomChanges: import("@/services/bookingsService").EditRoomInput[] = [];
    for (const r of editForm.rooms) {
      if (r.locked) continue;   // locked rows are never submitted
      const orig = editTarget.rooms.find(br => br.id === r.id);
      if (!orig) continue;
      const roomChanged  = r.room.trim()          !== orig.roomNumber;
      const datesChanged = r.checkIn              !== orig.checkInISO || r.checkOut !== orig.checkOutISO;
      const rateChanged  = parseFloat(r.bookingRate) !== orig.bookingRate;
      if (!roomChanged && !datesChanged && !rateChanged) continue;

      const hotelRoom = rooms.find(hr => hr.roomNumber === r.room.trim());
      roomChanges.push({
        id:           r.id,
        roomNumber:   r.room.trim(),
        roomCategory: hotelRoom?.category ?? orig.roomCategory,
        checkInISO:   r.checkIn,
        checkOutISO:  r.checkOut,
        nights:       calcNights(r.checkIn, r.checkOut),
        bookingRate:  parseFloat(r.bookingRate),
        // fixedRate intentionally omitted — not a booking_rooms column
      });
    }
    if (roomChanges.length > 0) {
      changes.rooms       = roomChanges;
      changes.totalAmount = editGrandTotal;   // recompute from per-room subtotals
    }

    // ── Partial-paid guard ────────────────────────────────────
    // If new grand total would fall below the already-recorded paid amount,
    // block the save — staff should use a checkout discount instead.
    if (changes.totalAmount !== undefined && changes.totalAmount < editTarget.amountPaid) {
      setEditErrors(prev => ({
        ...prev,
        _form: `Total ৳${changes.totalAmount!.toLocaleString()} would be below paid ` +
               `৳${editTarget!.amountPaid.toLocaleString()}. Use checkout discount instead.`,
      }));
      return;
    }

    if (Object.keys(changes).length === 0) { handleEditCancel(); return; }

    // ── Risky-edit review step ────────────────────────────────
    // Room, date, and rate changes get a confirmation modal showing a diff table.
    if (isRiskyEdit(changes)) {
      const diffs: Array<{ field: string; from: string; to: string }> = [];
      for (const rc of (changes.rooms ?? [])) {
        const orig = editTarget.rooms.find(br => br.id === rc.id);
        if (!orig) continue;
        if (rc.roomNumber !== orig.roomNumber)
          diffs.push({ field: `Room (${orig.roomNumber})`,      from: orig.roomNumber,   to: rc.roomNumber });
        if (rc.checkInISO !== orig.checkInISO)
          diffs.push({ field: `Check-in (${rc.roomNumber})`,    from: orig.checkInISO,   to: rc.checkInISO });
        if (rc.checkOutISO !== orig.checkOutISO)
          diffs.push({ field: `Check-out (${rc.roomNumber})`,   from: orig.checkOutISO,  to: rc.checkOutISO });
        if (rc.bookingRate !== orig.bookingRate)
          diffs.push({ field: `Rate (${rc.roomNumber})`,        from: `৳${orig.bookingRate}`, to: `৳${rc.bookingRate}` });
      }
      if (changes.totalAmount !== undefined)
        diffs.push({ field: "Total Amount", from: `৳${editTarget.totalAmount}`, to: `৳${changes.totalAmount}` });
      setConfirmDiffs(diffs);
      setPendingChanges(changes);
      return;
    }

    setEditSaving(true);
    updateBooking(editTarget.id, changes, editTarget);
    handleEditCancel();
  }

  function handleEditCancel() {
    // If we came from Room Board (?room= param), navigate back there
    if (roomParam) {
      window.location.href = '/';  // Back to Room Board (dashboard)
      return;
    }
    
    setEditTarget(null);
    setEditForm({ ...EMPTY_EDIT_FORM });
    setEditErrors({});
    setEditSaving(false);
  }

  // ── Render ─────────────────────────────────────────────────
  return (
    <div className="p-4 sm:p-7 space-y-5">

      {/* ══════════════════════════════════════════════════════
          PAGE HEADER
      ══════════════════════════════════════════════════════ */}
      <div className="flex items-start justify-between">
        <div>
          {initialRoom && (
            <Link href="/" className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-400 hover:text-slate-700 transition-colors mb-2 group">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 group-hover:-translate-x-0.5 transition-transform">
                <path d="M19 12H5M12 5l-7 7 7 7"/>
              </svg>
              Back to Room Board
            </Link>
          )}
          <h1 className="text-[22px] font-semibold text-slate-900 tracking-tight leading-none">Bookings</h1>
          <p className="text-[13px] text-slate-500 mt-1">{bookings.length} reservations total</p>
        </div>

        <div className="flex items-center gap-3">
          {!formOpen && (
            <button
              onClick={() => setFormOpen(true)}
              className="flex items-center gap-2 bg-slate-900 hover:bg-slate-800 text-white text-[13px] font-medium px-4 py-2.5 rounded-lg transition-colors shadow-sm"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                <path d="M12 5v14M5 12h14"/>
              </svg>
              New Booking
            </button>
          )}
        </div>
      </div>

      {/* ══════════════════════════════════════════════════════
          PAGE VIEW TABS
          "All Bookings" ↔ "Outstanding Dues"
      ══════════════════════════════════════════════════════ */}
      <div className="flex items-center gap-1 border-b border-slate-200 -mx-7 px-7">
        {([
          { key: "bookings" as const, label: "All Bookings",     count: bookings.length    },
          { key: "dues"     as const, label: "Outstanding Dues", count: dueBookings.length },
        ]).map(tab => (
          <button
            key={tab.key}
            onClick={() => setPageView(tab.key)}
            className={`flex items-center gap-2 px-5 py-3 text-[13px] font-semibold border-b-2 transition-colors -mb-px ${
              pageView === tab.key
                ? "border-slate-900 text-slate-900"
                : "border-transparent text-slate-400 hover:text-slate-700 hover:border-slate-300"
            }`}
          >
            {tab.label}
            <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${
              pageView === tab.key
                ? tab.key === "dues" && tab.count > 0
                  ? "bg-rose-600 text-white"
                  : "bg-slate-800 text-white"
                : tab.key === "dues" && tab.count > 0
                  ? "bg-rose-50 text-rose-600 ring-1 ring-rose-200"
                  : "bg-slate-100 text-slate-500"
            }`}>
              {tab.count}
            </span>
          </button>
        ))}
      </div>

      {/* ══════════════════════════════════════════════════════
          SUCCESS BANNER — always visible across both views
      ══════════════════════════════════════════════════════ */}
      {successMsg && (
        <div className="flex items-center gap-3 bg-emerald-50 border border-emerald-200 rounded-xl px-5 py-3.5">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-5 h-5 text-emerald-600 flex-shrink-0">
            <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
          </svg>
          <p className="text-[13px] font-medium text-emerald-800">{successMsg}</p>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          BOOKINGS VIEW — room banner, form, filters, table
      ══════════════════════════════════════════════════════ */}
      {pageView === "bookings" && (
      <>

      {/* ══════════════════════════════════════════════════════
          ROOM PRE-SELECTION BANNER
      ══════════════════════════════════════════════════════ */}
      {initialRoom && (
        <div className="flex items-start gap-3 bg-amber-50 border border-amber-200 rounded-xl px-5 py-4">
          <div className="mt-0.5 flex-shrink-0 w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className="w-4 h-4 text-amber-600">
              <rect x="3" y="4" width="18" height="17" rx="2"/>
              <path d="M3 10h18M8 2v4M16 2v4M8 14h2M8 18h2M14 14h2M14 18h2"/>
            </svg>
          </div>
          {(() => {
              const firstRowInfo = rooms.find(r => r.roomNumber === (form.rooms[0]?.room ?? "").trim());
              return (
                <>
                  <div className="flex-1 min-w-0">
                    <p className="text-[13.5px] font-semibold text-amber-900">Creating booking for Room {initialRoom}</p>
                    <p className="text-[12.5px] text-amber-700 mt-0.5">
                      {firstRowInfo
                        ? `${catDisplay(firstRowInfo.category)} · ৳${getCategoryPrice(firstRowInfo.category?.toLowerCase() ?? "", categories)}/night · up to ${firstRowInfo.capacity} guest${firstRowInfo.capacity !== 1 ? "s" : ""} — fill in the details below.`
                        : "Fill in the guest details below to confirm the reservation."}
                    </p>
                  </div>
                  {firstRowInfo && (
                    <span className="flex-shrink-0 text-[12px] font-bold text-amber-700 bg-amber-100 border border-amber-300 px-3 py-1.5 rounded-lg whitespace-nowrap">
                      {catDisplay(firstRowInfo.category)}
                    </span>
                  )}
                </>
              );
            })()}
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          NEW BOOKING MODAL (Modal A)
          Fixed overlay with backdrop. Opens when formOpen=true.
          Closes via handleCancel or close button.
      ══════════════════════════════════════════════════════ */}
      {formOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-sm flex items-center justify-center overflow-y-auto p-4"
          onClick={e => { if (e.target === e.currentTarget) handleCancel(); }}
        >
        <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl my-auto">

          {/* Form header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
            <div className="flex items-center gap-2.5">
              <div className="w-7 h-7 rounded-lg bg-slate-800 flex items-center justify-center">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-white">
                  <path d="M12 5v14M5 12h14"/>
                </svg>
              </div>
              <div>
                <h2 className="text-[13.5px] font-semibold text-slate-800 leading-none">New Booking</h2>
                <p className="text-[11.5px] text-slate-400 mt-0.5">Fields marked * are required</p>
              </div>
            </div>
            <button onClick={handleCancel} className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200 rounded-lg transition-colors">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
            </button>
          </div>

        <div className="overflow-y-auto max-h-[calc(90vh-120px)]">
          <form onSubmit={handleSubmit} noValidate>

            {/* ── Section 1: Reservation details ── */}
            <div className="p-6 space-y-5">

              {/* Booking-level fields: 4-col grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5">

                {/* Primary Guest Name */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Primary Guest <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    placeholder="Responsible guest name"
                    value={form.guest}
                    onChange={e => setField("guest", e.target.value)}
                    className={`w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                      placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                      ${errors.guest ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                  />
                  {errors.guest && <p className="mt-1 text-[11.5px] text-rose-600">{errors.guest}</p>}
                </div>

                {/* Phone */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Phone Number
                  </label>
                  <input
                    type="tel"
                    placeholder="e.g. +1 617 555 0101"
                    value={form.phone}
                    onChange={e => setField("phone", e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                      placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                  />
                </div>

                {/* Email (optional) */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Email <span className="text-slate-400 font-normal normal-case">(optional)</span>
                  </label>
                  <input
                    type="email"
                    placeholder="e.g. guest@example.com"
                    value={form.email}
                    onChange={e => setField("email", e.target.value)}
                    className={`w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                      placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                      ${errors.email ? "border-rose-400 bg-rose-50" : "border-slate-200"}`}
                  />
                  {errors.email && (
                    <p className="mt-1 text-[11.5px] text-rose-500">{errors.email}</p>
                  )}
                </div>

                {/* Booking Status */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Booking Status
                  </label>
                  <select
                    value={form.status}
                    onChange={e => setField("status", e.target.value as BookingStatus)}
                    className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition appearance-none cursor-pointer"
                  >
                    <option value="Confirmed">Confirmed</option>
                    <option value="Checked In">Checked In</option>
                  </select>
                </div>

                {/* Booked By — sales-credit attribution (Employee Sales Report).
                    Preselects the signed-in user's employee row; any staff may
                    pick another when entering a booking on someone's behalf. */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Booked By
                  </label>
                  <select
                    value={form.bookedByEmployeeId}
                    onChange={e => setField("bookedByEmployeeId", e.target.value)}
                    className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition appearance-none cursor-pointer"
                  >
                    <option value="">— Unassigned —</option>
                    {activeEmployees.map(emp => (
                      <option key={emp.id} value={emp.id}>
                        {emp.fullName}{emp.designation ? ` (${emp.designation})` : ""}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              {/* ── Rooms sub-section ── */}
              <div>
                <div className="flex items-center gap-3 mb-4">
                  <span className="text-[11px] font-bold text-slate-400 uppercase tracking-widest whitespace-nowrap">
                    Rooms
                  </span>
                  <div className="flex-1 h-px bg-slate-100" />
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={addRoom}
                      className="flex items-center gap-1.5 text-[12px] font-semibold text-amber-600 hover:text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 px-3 py-1.5 rounded-lg transition-colors"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3.5 h-3.5">
                        <path d="M12 5v14M5 12h14"/>
                      </svg>
                      Add Room
                    </button>
                    <button
                      type="button"
                      onClick={() => openBlockDialog()}
                      className="flex items-center gap-1.5 text-[12px] font-semibold text-violet-600 hover:text-violet-700 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-3 py-1.5 rounded-lg transition-colors"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3.5 h-3.5">
                        <rect x="2" y="3" width="20" height="5" rx="1"/><rect x="2" y="10" width="20" height="5" rx="1"/><rect x="2" y="17" width="10" height="4" rx="1"/><path d="M18 19h4M20 17v4"/>
                      </svg>
                      Add Block
                    </button>
                  </div>
                </div>

                <div className="space-y-4">
                  {renderOrder.map(entry => {

                    // ── Helper: render one editable room card ──────────────
                    const renderRoomCard = (r: RoomFormRow, opts: { label: string; onRemove?: () => void; inBlock?: boolean }) => {
                      const rowInfo     = rooms.find(x => x.roomNumber === r.room.trim());
                      const n           = rowNights(r);
                      const rowConflict = roomConflicts[r.id] ?? null;
                      const dupConflict = duplicateConflicts[r.id] ?? null;
                      const rowErr      = errors.rooms?.[r.id];
                      const fixedNum    = parseFloat(r.fixedRate)   || getCategoryPrice(rowInfo?.category?.toLowerCase() ?? "", categories) || 0;
                      const bookingNum  = parseFloat(r.bookingRate) || fixedNum;
                      const discPerNight = fixedNum > 0 && bookingNum < fixedNum ? fixedNum - bookingNum : 0;
                      const discPct     = fixedNum > 0 && discPerNight > 0 ? Math.round((discPerNight / fixedNum) * 100) : 0;
                      return (
                        <div key={r.id} className={`border rounded-xl p-4 space-y-4 ${opts.inBlock ? "border-violet-100 bg-violet-50/20" : "border-slate-200 bg-slate-50/50"}`}>

                          {/* Card header */}
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-2">
                              <span className="text-[12px] font-bold text-slate-500 uppercase tracking-wide">{opts.label}</span>
                              {opts.inBlock && r.blockId && (() => {
                                const bl = blocks.find(b => b.id === r.blockId);
                                if (bl && r.bookingRate !== "" && r.bookingRate !== bl.bookingRate) {
                                  return <span className="text-[10px] font-semibold text-violet-700 bg-violet-100 border border-violet-200 px-1.5 py-0.5 rounded">Modified</span>;
                                }
                                return null;
                              })()}
                            </div>
                            {opts.onRemove && (
                              <button
                                type="button"
                                onClick={opts.onRemove}
                                className="w-7 h-7 flex items-center justify-center text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                                title="Remove this room"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5">
                                  <path d="M18 6L6 18M6 6l12 12"/>
                                </svg>
                              </button>
                            )}
                          </div>

                          {/* Room fields grid */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">

                            {/* Room Number */}
                            <div>
                              <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                                Room Number <span className="text-rose-500">*</span>
                              </label>
                              <div className="relative">
                                <input
                                  type="text"
                                  placeholder="e.g. 204"
                                  value={r.room}
                                  onChange={e => updateRoom(r.id, { room: e.target.value })}
                                  className={`w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                                    placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                                    ${rowErr?.room ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                                />
                                {rowInfo && (
                                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-semibold text-amber-600 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded pointer-events-none">
                                    {catDisplay(rowInfo.category)}
                                  </span>
                                )}
                              </div>
                              {rowErr?.room && <p className="mt-1 text-[11.5px] text-rose-600">{rowErr.room}</p>}
                            </div>

                            {/* Check-in */}
                            <div>
                              <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                                Check-in <span className="text-rose-500">*</span>
                              </label>
                              <input
                                type="date"
                                value={r.checkIn}
                                onChange={e => updateRoom(r.id, { checkIn: e.target.value })}
                                className={`w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                                  focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                                  ${rowErr?.checkIn ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                              />
                              {rowErr?.checkIn && <p className="mt-1 text-[11.5px] text-rose-600">{rowErr.checkIn}</p>}
                              <p className="mt-1 text-[11px] text-slate-400">Past dates allowed.</p>
                            </div>

                            {/* Check-out */}
                            <div>
                              <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                                Check-out <span className="text-rose-500">*</span>
                              </label>
                              <input
                                type="date"
                                min={r.checkIn || TODAY}
                                value={r.checkOut}
                                onChange={e => updateRoom(r.id, { checkOut: e.target.value })}
                                className={`w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                                  focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                                  ${rowErr?.checkOut ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                              />
                              {rowErr?.checkOut && <p className="mt-1 text-[11.5px] text-rose-600">{rowErr.checkOut}</p>}
                            </div>

                            {/* Booking Rate */}
                            <div>
                              <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                                Rate / Night
                              </label>
                              <div className="relative">
                                <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none text-[13px]">৳</span>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  placeholder={rowInfo ? String(getCategoryPrice(rowInfo.category?.toLowerCase() ?? "", categories)) : "0.00"}
                                  id={`rate-input-${r.id}`}
                                  value={r.bookingRate}
                                  onChange={e => updateRoom(r.id, { bookingRate: e.target.value })}
                                  onWheel={e => (e.target as HTMLInputElement).blur()}
                                  className={`w-full pl-7 pr-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border rounded-lg
                                    placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                                    [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none
                                    ${rowErr?.bookingRate ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                                />
                              </div>
                              {ratePeriodLabels.get(r.id) && (
                                <p className="mt-1 text-[11px] font-medium text-violet-700">
                                  {ratePeriodLabels.get(r.id)} rate applied — edit to override
                                </p>
                              )}
                              {r.fixedRate && r.fixedRate !== r.bookingRate && (
                                <p className="mt-1 text-[11px] text-slate-400">Published: ৳{r.fixedRate}</p>
                              )}
                              {/* bookingNum mirrors the submit guard's rate fallback exactly */}
                              <FloorHint floor={resolveCategoryFloor(r.room.trim(), rooms, categories)} rate={bookingNum} />
                              {rowErr?.bookingRate && <p className="mt-1 text-[11.5px] text-rose-600">{rowErr.bookingRate}</p>}
                            </div>
                          </div>

                          {/* Discount badge */}
                          {discPerNight > 0 && (
                            <div className="flex items-center gap-2 text-[12px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                                <path d="M20 12V22H4V12"/><path d="M22 7H2v5h20V7z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 010-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 000-5C13 2 12 7 12 7z"/>
                              </svg>
                              <span>
                                <span className="font-bold">{discPct}% discount</span>
                                {" · "}৳{discPerNight.toLocaleString()}/night off
                                {n > 0 && <span className="font-bold"> · Total saving: ৳{(discPerNight * n).toLocaleString()}</span>}
                              </span>
                            </div>
                          )}

                          {/* Stay summary strip */}
                          {n > 0 && (
                            <div className="flex items-center gap-3 bg-sky-50 border border-sky-200 rounded-lg px-4 py-2.5">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className="w-4 h-4 text-sky-500 flex-shrink-0">
                                <circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>
                              </svg>
                              <p className="text-[13px] leading-relaxed">
                                <span className="font-bold text-sky-800">{dayName(r.checkIn)}</span>
                                {" "}<span className="text-sky-700">{formatDateShort(r.checkIn)}</span>
                                {" "}<span className="text-sky-400 mx-0.5">→</span>{" "}
                                <span className="font-bold text-sky-800">{dayName(r.checkOut)}</span>
                                {" "}<span className="text-sky-700">{formatDateShort(r.checkOut)}</span>
                                {" = "}
                                <span className="font-bold text-sky-900">{n} night{n !== 1 ? "s" : ""}</span>
                                {rowInfo && (
                                  <span className="text-sky-600 ml-2 font-medium">
                                    · ৳{(bookingNum * n).toLocaleString()} total
                                  </span>
                                )}
                                <span className="text-sky-500 text-[11.5px] ml-2">· Check-in 12:00 PM · Check-out 11:59 AM</span>
                              </p>
                            </div>
                          )}

                          {/* Conflict warnings */}
                          {rowConflict && (
                            <div className="flex items-start gap-2.5 bg-rose-50 border border-rose-200 rounded-lg px-4 py-3">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5">
                                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/>
                              </svg>
                              <p className="text-[12px] text-rose-700 leading-relaxed">
                                <span className="font-semibold">Room unavailable.</span>{" "}
                                Room {r.room} is already booked{" "}
                                <span className="font-medium">{rowConflict.checkIn} – {rowConflict.checkOut}</span>{" "}
                                (booking <span className="font-mono">{rowConflict.id}</span>, status: {rowConflict.status}).
                              </p>
                            </div>
                          )}
                          {!rowConflict && dupConflict && (
                            <div className="flex items-start gap-2.5 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5">
                                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/>
                              </svg>
                              <p className="text-[12px] text-amber-800 leading-relaxed">
                                <span className="font-semibold">Duplicate room.</span>{" "}
                                Room {r.room} appears more than once with overlapping dates in this booking.
                              </p>
                            </div>
                          )}
                        </div>
                      );
                    };

                    // ── Single-room entry ──────────────────────────────────
                    if (entry.type === "single") {
                      const singleIdx = form.rooms.indexOf(entry.row);
                      return renderRoomCard(entry.row, {
                        label:    `Room ${singleIdx + 1}`,
                        onRemove: form.rooms.length > 1 ? () => removeRoom(entry.row.id) : undefined,
                      });
                    }

                    // ── Block entry ────────────────────────────────────────
                    const { block, rows: blockRows } = entry;
                    const blockIdx   = blocks.findIndex(bl => bl.id === block.id);
                    const blockNum   = blockIdx + 1;
                    const blockNights = calcNights(block.checkIn, block.checkOut);
                    const blockRate   = parseFloat(block.bookingRate) || 0;
                    const blockSubtotal = blockRate * blockNights * blockRows.length;
                    const blockConflictCount = blockRows.filter(r => roomConflicts[r.id] || duplicateConflicts[r.id]).length;

                    return (
                      <div key={block.id} className="border border-violet-200 rounded-xl overflow-hidden">
                        {/* Block header */}
                        <div className="flex items-start justify-between gap-3 px-4 py-3 bg-violet-50">
                          <button
                            type="button"
                            onClick={() => toggleBlockExpanded(block.id)}
                            className="flex items-start gap-2.5 flex-1 min-w-0 text-left"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
                              className={`w-4 h-4 text-violet-500 flex-shrink-0 mt-0.5 transition-transform ${block.expanded ? "rotate-90" : ""}`}>
                              <path d="M9 18l6-6-6-6"/>
                            </svg>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-[12px] font-bold text-violet-800 uppercase tracking-wide">Block {blockNum}</span>
                                <span className="text-[11.5px] text-violet-600">· {blockRows.length} {catDisplay(block.category)} room{blockRows.length !== 1 ? "s" : ""}</span>
                              </div>
                              <p className="text-[11.5px] text-slate-500 mt-0.5">
                                {block.checkIn && block.checkOut ? `${formatDateShort(block.checkIn)} → ${formatDateShort(block.checkOut)}` : ""}
                                {blockNights > 0 ? ` · ${blockNights} night${blockNights !== 1 ? "s" : ""}` : ""}
                                {blockRate > 0 ? ` · ৳${blockRate.toLocaleString()}/nt` : ""}
                              </p>
                              {blockSubtotal > 0 && (
                                <p className="text-[11.5px] font-semibold text-violet-700 mt-0.5">Subtotal: ৳{blockSubtotal.toLocaleString()}</p>
                              )}
                              <p className="text-[11px] text-slate-400 mt-0.5">
                                Rooms: {blockRows.map(r => r.room || "?").join(", ")}
                              </p>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeBlock(block.id)}
                            className="flex items-center gap-1 text-[11.5px] font-medium text-slate-400 hover:text-red-500 transition-colors flex-shrink-0 pt-0.5"
                            title="Remove this block"
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5">
                              <path d="M18 6L6 18M6 6l12 12"/>
                            </svg>
                            Remove
                          </button>
                        </div>

                        {/* Collapsed conflict summary */}
                        {!block.expanded && blockConflictCount > 0 && (
                          <div className="flex items-center gap-2 px-4 py-2 bg-amber-50 border-t border-amber-200">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0">
                              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/>
                            </svg>
                            <p className="text-[11.5px] text-amber-800">
                              {blockConflictCount} room{blockConflictCount !== 1 ? "s" : ""} in this block have conflicts. Expand to review.
                            </p>
                          </div>
                        )}

                        {/* Expanded per-room cards */}
                        {block.expanded && (
                          <div className="border-t border-violet-100 p-3 space-y-3">
                            {blockRows.map((r, i) =>
                              renderRoomCard(r, {
                                label:    `Room ${i + 1} of ${blockRows.length}`,
                                onRemove: () => removeRowFromBlock(r.id),
                                inBlock:  true,
                              })
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* ── Section 2: Guests ── */}
            <div className="px-6 pb-5">

              {/* Separator */}
              <div className="flex items-center gap-3 mb-5">
                <span className="text-[11px] font-bold text-slate-400 uppercase tracking-widest whitespace-nowrap">
                  Guests
                </span>
                <div className="flex-1 h-px bg-slate-100" />
              </div>

              {/* Total Guests */}
              <div className="flex items-end gap-6 mb-5">
                <div className="w-44">
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Total Guests in Room
                  </label>
                  <input
                    type="number"
                    min={1}
                    max={10}
                    value={guestsDraft ?? String(form.totalGuests)}
                    onChange={e => {
                      const raw = e.target.value;
                      setGuestsDraft(raw);
                      const n = parseInt(raw, 10);
                      if (!isNaN(n) && n >= 1) setField("totalGuests", n);   // live labels
                    }}
                    onBlur={() => {
                      if (guestsDraft === null) return;
                      const n = parseInt(guestsDraft, 10);
                      setField("totalGuests", !isNaN(n) && n >= 1 ? n : 1);
                      setGuestsDraft(null);
                    }}
                    className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                  />
                </div>

                {/* Contextual hint */}
                <p className="text-[12px] text-slate-400 pb-2.5 leading-relaxed">
                  {form.totalGuests === 1
                    ? "Primary guest only."
                    : `${form.totalGuests} guests total — ${form.totalGuests - 1} additional.`}
                </p>
              </div>

              {/* Additional Guests list */}
              <div>
                <div className="flex items-center justify-between mb-3">
                  <div>
                    <span className="text-[12px] font-semibold text-slate-600 uppercase tracking-wide">
                      Additional Guests
                    </span>
                    <span className="ml-2 text-[12px] text-slate-400">(optional — name extra guests sharing the room)</span>
                  </div>
                  <button
                    type="button"
                    onClick={addAdditionalGuest}
                    className="flex items-center gap-1.5 text-[12px] font-semibold text-amber-600 hover:text-amber-700 bg-amber-50 hover:bg-amber-100 border border-amber-200 px-3 py-1.5 rounded-lg transition-colors"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3.5 h-3.5">
                      <path d="M12 5v14M5 12h14"/>
                    </svg>
                    Add guest
                  </button>
                </div>

                {form.additionalGuests.length === 0 ? (
                  <p className="text-[12.5px] text-slate-400 italic py-2">
                    No additional guests listed yet.
                  </p>
                ) : (
                  <div className="space-y-2.5">

                    {/* Column labels */}
                    <div className="flex items-center gap-2 px-1">
                      <span className="w-6 flex-shrink-0" />
                      <span className="flex-1 text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Full Name</span>
                      <span className="w-36 text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Nationality</span>
                      <span className="w-8 flex-shrink-0" />
                    </div>

                    {form.additionalGuests.map((guest, i) => (
                      <div key={i} className="flex items-center gap-2">
                        {/* Row number — starts at 2 since primary is guest #1 */}
                        <span className="w-6 text-[11.5px] text-slate-400 font-medium text-right flex-shrink-0">
                          {i + 2}.
                        </span>

                        {/* Name */}
                        <input
                          type="text"
                          placeholder="Guest full name"
                          value={guest.name}
                          onChange={e => updateAdditionalGuest(i, "name", e.target.value)}
                          className="flex-1 px-3 py-2 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                            placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                        />

                        {/* Nationality */}
                        <input
                          type="text"
                          placeholder="e.g. French"
                          value={guest.nationality}
                          onChange={e => updateAdditionalGuest(i, "nationality", e.target.value)}
                          className="w-36 px-3 py-2 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                            placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                        />

                        {/* Remove */}
                        <button
                          type="button"
                          onClick={() => removeAdditionalGuest(i)}
                          className="w-8 h-8 flex items-center justify-center text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors flex-shrink-0"
                          title="Remove guest"
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                            <path d="M18 6L6 18M6 6l12 12"/>
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* ── Section 2b: Guest Documents ── */}
            <div className="px-6 pb-5">

              {/* Section separator */}
              <div className="flex items-center gap-3 mb-4">
                <span className="text-[11px] font-bold text-slate-400 uppercase tracking-widest whitespace-nowrap">
                  Guest Documents
                </span>
                <div className="flex-1 h-px bg-slate-100" />
                <span className="text-[11px] text-slate-400 italic">Optional</span>
              </div>

              {/* Helper hint */}
              <p className="text-[12px] text-slate-400 mb-4">
                Upload guest ID, passport, or other documents now. You can also upload them later from the Documents button on any booking.
              </p>

              {/* Pending doc entries */}
              {pendingDocs.length > 0 && (
                <div className="space-y-3 mb-4">
                  {pendingDocs.map((pd, i) => (
                    <div key={pd.id} className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3">

                      {/* Row header */}
                      <div className="flex items-center justify-between">
                        <span className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide">
                          Document {i + 1}
                        </span>
                        <button
                          type="button"
                          onClick={() => removePendingDoc(pd.id)}
                          className="w-7 h-7 flex items-center justify-center text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                          title="Remove document"
                        >
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5">
                            <path d="M18 6L6 18M6 6l12 12"/>
                          </svg>
                        </button>
                      </div>

                      {/* Document type */}
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                          Document Type <span className="text-rose-400">*</span>
                        </label>
                        <select
                          value={pd.docType}
                          onChange={e => updatePendingDoc(pd.id, "docType", e.target.value)}
                          className="w-full px-3 py-2 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                        >
                          <option value="">Select type…</option>
                          {DOCUMENT_TYPES.map(t => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      </div>

                      {/* File */}
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                          File <span className="text-rose-400">*</span>
                        </label>
                        <input
                          type="file"
                          accept={ALLOWED_MIME_TYPES.join(",")}
                          onChange={e => handlePendingFileChange(pd.id, e)}
                          className="w-full text-[12.5px] text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0
                            file:text-[12px] file:font-semibold file:bg-amber-50 file:text-amber-700 hover:file:bg-amber-100
                            cursor-pointer transition"
                        />
                        <p className="text-[11px] text-slate-400 mt-1">{ALLOWED_EXTENSIONS_LABEL} — max 10 MB</p>
                      </div>

                      {/* Note */}
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                          Note <span className="text-slate-400 font-normal normal-case">(optional)</span>
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Front side of ID"
                          value={pd.note}
                          onChange={e => updatePendingDoc(pd.id, "note", e.target.value)}
                          className="w-full px-3 py-2 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                            placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Add document button */}
              <button
                type="button"
                onClick={addPendingDoc}
                className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-violet-600 hover:text-violet-800 transition-colors"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
                  <circle cx="12" cy="12" r="10"/>
                  <path d="M12 8v8M8 12h8"/>
                </svg>
                Add Document
              </button>

              {/* Pre-submit error (e.g. missing type or file) */}
              {pendingDocError && (
                <p className="mt-2 text-[12px] text-rose-500 font-medium">{pendingDocError}</p>
              )}
            </div>

            {/* ── Section 3: Payment ── */}
            <div className="px-6 pb-5">

              {/* Section separator */}
              <div className="flex items-center gap-3 mb-5">
                <span className="text-[11px] font-bold text-slate-400 uppercase tracking-widest whitespace-nowrap">
                  Payment
                </span>
                <div className="flex-1 h-px bg-slate-100" />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">

                {/* Grand Total — read-only, derived from room rows */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Grand Total (BDT)
                  </label>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none">৳</span>
                    <div className="w-full pl-7 pr-3.5 py-2.5 text-[13.5px] font-semibold text-slate-800 bg-slate-50 border border-slate-200 rounded-lg">
                      {grandTotal > 0 ? grandTotal.toLocaleString() : <span className="text-slate-400 font-normal">0.00</span>}
                    </div>
                  </div>
                  <p className="mt-1 text-[11.5px] text-slate-400">
                    Auto-computed from all room rows · {form.rooms.length} room{form.rooms.length !== 1 ? "s" : ""} · {totalNights} night{totalNights !== 1 ? "s" : ""}
                  </p>
                </div>

                {/* Amount Paid */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Amount Paid at Booking
                  </label>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none">
                      ৳
                    </span>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="0.00"
                      value={form.amountPaid}
                      onChange={e => setField("amountPaid", e.target.value)}
                      onWheel={e => (e.target as HTMLInputElement).blur()}
                      className="w-full pl-7 pr-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                        placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                        [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                    />
                  </div>
                  <p className="mt-1 text-[11.5px] text-slate-400">
                    Deposit or full payment collected now. Leave 0 if nothing paid yet.
                  </p>
                </div>

                {/* Payment Method — shown only when an initial payment is being collected */}
                {amountPaidNum > 0 && (
                  <div>
                    <label
                      htmlFor="bookingPayMethod"
                      className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide"
                    >
                      Payment Method
                    </label>
                    <select
                      id="bookingPayMethod"
                      value={bookingPayMethod}
                      onChange={e => setBookingPayMethod(e.target.value as PaymentMethod)}
                      className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg
                        focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                    >
                      {PAYMENT_METHODS.map(m => (
                        <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>
                      ))}
                    </select>
                  </div>
                )}

                {/* Due Amount + Payment Status — read-only, auto-computed */}
                <div className="sm:col-span-2 flex flex-wrap items-center gap-6 bg-slate-50 border border-slate-200 rounded-lg px-5 py-3.5">

                  {/* Due */}
                  <div>
                    <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-0.5">
                      Due Amount
                    </p>
                    <p className={`text-[18px] font-bold ${dueAmount > 0 ? "text-rose-600" : "text-emerald-600"}`}>
                      ৳{dueAmount.toLocaleString()}
                    </p>
                  </div>

                  <div className="h-8 w-px bg-slate-200 hidden sm:block" />

                  {/* Payment Status badge */}
                  <div>
                    <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-1.5">
                      Payment Status
                    </p>
                    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[12px] font-semibold ${paymentBadge(formPayStatus)}`}>
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${paymentDot(formPayStatus)}`} />
                      {formPayStatus}
                    </span>
                  </div>

                  <div className="flex-1" />

                  <p className="text-[11.5px] text-slate-400 italic">
                    Auto-computed · will update as you type
                  </p>
                </div>
              </div>
            </div>

            {/* ── Booking summary strip ── */}
            {totalNights > 0 && (
              <div className="mx-6 mb-4 bg-slate-50 border border-slate-200 rounded-lg px-4 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
                <div className="text-center">
                  <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Room{form.rooms.length !== 1 ? "s" : ""}</p>
                  <p className="text-[18px] font-bold text-slate-800">{form.rooms.length}</p>
                </div>
                <div className="h-8 w-px bg-slate-200" />
                <div className="text-center">
                  <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Total Nights</p>
                  <p className="text-[18px] font-bold text-slate-800">{stayNights}</p>
                </div>
                <div className="h-8 w-px bg-slate-200" />
                <div className="text-center">
                  <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Guests</p>
                  <p className="text-[18px] font-bold text-slate-800">{form.totalGuests}</p>
                </div>
                {grandTotal > 0 && (
                  <>
                    <div className="h-8 w-px bg-slate-200" />
                    <div className="text-center">
                      <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Total</p>
                      <p className="text-[18px] font-bold text-slate-800">৳{grandTotal.toLocaleString()}</p>
                    </div>
                    <div className="h-8 w-px bg-slate-200" />
                    <div className="text-center">
                      <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Paid</p>
                      <p className="text-[18px] font-bold text-emerald-600">৳{amountPaidNum.toLocaleString()}</p>
                    </div>
                    <div className="h-8 w-px bg-slate-200" />
                    <div className="text-center">
                      <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">Due</p>
                      <p className={`text-[18px] font-bold ${dueAmount > 0 ? "text-rose-600" : "text-emerald-600"}`}>
                        ৳{dueAmount.toLocaleString()}
                      </p>
                    </div>
                  </>
                )}
                <div className="flex-1" />
                <p className="text-[11.5px] text-slate-400 italic">
                  {form.rooms.length === 1 ? "Room" : "Rooms"} will be marked Reserved on confirm
                </p>
              </div>
            )}

            {/* Create-failure banner — DB rejected the booking; form stays open */}
            {submitError && (
              <div className="mx-6 mb-3 flex items-start gap-2.5 text-[12.5px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-4 py-3">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 flex-shrink-0 mt-0.5">
                  <circle cx="12" cy="12" r="10"/><path d="M12 8v4"/><path d="M12 16h.01"/>
                </svg>
                <p className="font-medium">{submitError}</p>
              </div>
            )}

            {/* Form actions */}
            <div className="flex items-center justify-end gap-3 px-6 pb-5">
              <button
                type="button"
                onClick={handleCancel}
                disabled={submitting}
                className="px-4 py-2.5 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="flex items-center gap-2 px-5 py-2.5 text-[13px] font-semibold text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors shadow-sm disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                  <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
                </svg>
                {submitting ? "Creating…" : "Confirm Booking"}
              </button>
            </div>
          </form>
        </div>
        </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          FILTER TABS
      ══════════════════════════════════════════════════════ */}
      <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-xl p-1 w-fit shadow-sm">
        {Object.entries(counts).map(([label, count]) => (
          <button
            key={label}
            onClick={() => setActiveFilter(label)}
            className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-colors ${
              activeFilter === label
                ? "bg-slate-900 text-white shadow-sm"
                : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
            }`}
          >
            {label}
            <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${
              activeFilter === label ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
            }`}>
              {count}
            </span>
          </button>
        ))}
      </div>

      {/* ── Toolbar: search + date range ───────────────────── */}
      <div className="flex items-center gap-3 flex-wrap">

        {/* Search */}
        <div className="relative w-full max-w-sm">
          <svg
            viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="2" strokeLinecap="round"
            className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400 pointer-events-none"
          >
            <circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>
          </svg>
          <input
            type="text"
            placeholder="Search by booking ID, phone, or guest name…"
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            className="w-full pl-9 pr-8 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-xl
              placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-transparent
              shadow-sm transition"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery("")}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 w-5 h-5 flex items-center justify-center
                text-slate-400 hover:text-slate-700 rounded-full hover:bg-slate-100 transition-colors"
              aria-label="Clear search"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3">
                <path d="M18 6L6 18M6 6l12 12"/>
              </svg>
            </button>
          )}
        </div>

        {/* Spacer */}
        <div className="flex-1" />

        {/* Date range filter */}
        <div className="flex items-center gap-2 flex-wrap">
          <label className="text-[12px] font-semibold text-slate-500 uppercase tracking-wide shrink-0">
            Check-in
          </label>

          <input
            type="date"
            value={dateFilterActive ? dateFrom : ""}
            disabled={!dateFilterActive}
            onChange={e => setDateFrom(e.target.value)}
            className={`px-2.5 py-1.5 text-[12.5px] rounded-lg border transition
              focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent
              ${dateFilterActive
                ? "border-slate-200 text-slate-700 bg-white"
                : "border-slate-100 text-slate-300 bg-slate-50 cursor-not-allowed"}`}
          />

          <span className="text-[12px] text-slate-400">→</span>

          <input
            type="date"
            value={dateFilterActive ? dateTo : ""}
            disabled={!dateFilterActive}
            onChange={e => setDateTo(e.target.value)}
            className={`px-2.5 py-1.5 text-[12.5px] rounded-lg border transition
              focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent
              ${dateFilterActive
                ? "border-slate-200 text-slate-700 bg-white"
                : "border-slate-100 text-slate-300 bg-slate-50 cursor-not-allowed"}`}
          />

          {/* "All Dates" toggle — amber fill when active (filter OFF), outlined when filter is ON */}
          <button
            onClick={() => setDateFilterActive(v => !v)}
            className={`px-3 py-1.5 text-[12px] font-semibold rounded-lg border transition
              ${!dateFilterActive
                ? "bg-amber-500 border-amber-500 text-white"
                : "border-slate-200 text-slate-500 bg-white hover:bg-slate-50"}`}
          >
            All Dates
          </button>
        </div>

      </div>

      {/* ══════════════════════════════════════════════════════
          BOOKINGS TABLE
      ══════════════════════════════════════════════════════ */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        {/* Bounded scroll viewport — caps the table at roughly one screen so the
            horizontal scrollbar stays on screen instead of sitting below the fold
            on large monitors. Rows scroll vertically inside; the pagination bar
            below stays put. Uncapped below md: so phones keep normal page flow. */}
        {/* Identifier-search override notice — the screen must not silently
            contradict its own range chips (2026-08-25). */}
        {identifierSearchActive && dateRangeActive && (
          <div className="flex items-center gap-2 bg-sky-50 border-b border-sky-100 px-5 py-2">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-sky-500 flex-shrink-0">
              <circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>
            </svg>
            <p className="text-[12px] font-medium text-sky-800">
              ID search — showing all dates; the range filter is suspended while searching by {searchClass?.kind === "phone" ? "phone number" : "booking ref"}. Clear the search to restore the range.
            </p>
          </div>
        )}
        <div className="overflow-auto overscroll-x-contain md:max-h-[calc(100vh-22rem)]">
          {/* PINNED WIDTHS (2026-09-06, third layout pass): table-fixed +
              explicit per-column widths so auto-layout can never distribute
              slack into mid-table gaps or push Action off-screen. Budget:
              content = viewport − 240px sidebar − 56px padding → 1070px at
              1366, 1240px at 1536. Base sum 1058px; Total/Paid (90px each)
              join at 2xl → 1238px. Zero horizontal scroll at both targets. */}
          <table className="w-full table-fixed text-[13px]">
            <thead className="sticky top-0 z-20">
              <tr className="bg-slate-50 border-b border-slate-200">
                {([
                  { h: "ID",            cls: "text-left w-[64px]"  },
                  { h: "Primary Guest", cls: "text-left w-[180px]" },
                  { h: "Room",          cls: "text-left w-[140px]" },
                  { h: "Stay",          cls: "text-left w-[156px]" },
                  { h: "Status",        cls: "text-left w-[126px]" },
                  { h: "Total",         cls: "text-right w-[90px] hidden 2xl:table-cell" },
                  { h: "Paid",          cls: "text-right w-[90px] hidden 2xl:table-cell" },
                  { h: "Due",           cls: "text-right w-[90px]" },
                  { h: "Payment",       cls: "text-left w-[104px]" },
                  { h: "Action",        cls: "text-left w-[180px]" },
                ]).map(({ h, cls }) => (
                  <th key={h} className={`${cls} px-4 py-3 text-[11px] font-semibold text-slate-400 uppercase tracking-wider whitespace-nowrap bg-slate-50 shadow-[0_1px_0_0_#e2e8f0]`}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200">
              {filteredBookings.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-5 py-10 text-center text-[13px] text-slate-400">
                    {searchQuery.trim()
                      ? "No bookings match your search."
                      : "No bookings match this filter."}
                  </td>
                </tr>
              ) : pagedBookings.map((b) => {
                const action  = nextAction(b.status);
                const due     = calcTrueDue(b);
                const isFutureCheckIn = action?.next === "Checked In" && !canCheckInToday(b.checkInISO);
                const confirmedRoomsInBooking = b.rooms.filter(rm => rm.status === "Confirmed");
                const showBulkCheckboxes = confirmedRoomsInBooking.length >= 2;
                // Data attr for the ?room= scroll highlight — the
                // representing room, never a cancelled rows[0] (BK-2077).
                const firstRoomNum = representingRooms(b.rooms)[0]?.roomNumber ?? "";
                return (
                  <Fragment key={b.id}>
                  <tr
                    data-room-cell={firstRoomNum}
                    className={`transition-colors ${
                      b.isNew ? "bg-emerald-50/60 hover:bg-emerald-50" : "even:bg-slate-50/50 hover:bg-slate-100/60"
                    }`}
                  >
                    {/* ID — BK- de-emphasized, number prominent */}
                    <td className="px-3 py-8">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-[11.5px] whitespace-nowrap">
                          <span className="text-slate-300">BK-</span>
                          <span className="text-slate-500 font-semibold">{b.id.replace(/^BK-/, "")}</span>
                        </span>
                        {b.isNew && (
                          <span className="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-1.5 py-0.5 rounded-full uppercase tracking-wide">
                            New
                          </span>
                        )}
                        {identifierSearchActive && dateRangeActive && !inDateRange(b) && (
                          <span
                            className="text-[10px] font-semibold text-sky-700 bg-sky-50 border border-sky-200 px-1.5 py-0.5 rounded-full whitespace-nowrap"
                            title="This row's check-in falls outside the selected date range — shown because ID searches cover all dates."
                          >
                            outside selected date range
                          </span>
                        )}
                      </div>
                    </td>

                    {/* Primary Guest */}
                    <td className="px-3 py-8">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold ${avatarColor(b.guestName)}`}>
                          {initials(b.guestName)}
                        </div>
                        <div>
                          <p className="font-semibold text-slate-800 truncate">{b.guestName}</p>
                          {b.phone && b.phone !== "—" && (
                            <p className="text-[11px] text-slate-400 truncate mt-1">{b.phone}</p>
                          )}
                        </div>
                      </div>
                    </td>

                    {/* Room — multi-room cells toggle an inline detail row */}
                    {/* Room — guest count merged in (2026-08-26 layout rework);
                        additional guest names live in the title tooltip + booking data */}
                    {(() => {
                      const { top, sub } = roomCellDisplay(b.rooms, catDisplay);
                      const expanded = expandedBookingId === b.id;
                      const guestsBit = `${b.totalGuests} ${b.totalGuests === 1 ? "guest" : "guests"}`;
                      const namesTitle = b.additionalGuests.length > 0
                        ? `Additional: ${b.additionalGuests.map(g => g.name).join(", ")}` : undefined;
                      return (
                        <td
                          className="px-3 py-8 cursor-pointer select-none"
                          onClick={() => toggleExpandedBooking(b.id)}
                          title={namesTitle}
                        >
                          <div className="flex items-center gap-1">
                            <p className="font-semibold text-slate-800 truncate">{top}</p>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={`w-3 h-3 text-slate-400 ml-0.5 flex-shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}>
                              <path d="M6 9l6 6 6-6"/>
                            </svg>
                          </div>
                          <p className="text-[11px] text-slate-400 truncate mt-1">{sub ? `${sub} · ` : ""}{guestsBit}</p>
                        </td>
                      );
                    })()}

                    {/* Stay — dates + nights merged; full dates in the tooltip */}
                    <td className="px-3 py-8 text-[12.5px] text-slate-600 whitespace-nowrap" title={`${b.checkIn} → ${b.checkOut}`}>
                      {b.checkIn.replace(/, \d{4}$/, "")} → {b.checkOut.replace(/, \d{4}$/, "")}
                      <span className="text-slate-400 text-[12px]"> · {b.nights}nt</span>
                    </td>

                    {/* Status cell
                        Override badge logic:
                        • due > 0 + override used → ACTIVE WARNING (amber): balance still outstanding
                        • due = 0 + override used → HISTORY NOTE (slate): settled after checkout
                        • no override            → nothing extra shown
                        `due` is already computed above from live booking data, never stale. */}
                    <td className="px-3 py-8">
                      <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11.5px] font-semibold whitespace-nowrap ${statusBadge(b.status)}`}>
                        {b.status}
                      </span>
                      {b.checkoutOverride?.used && (
                        due > 0 ? (
                          /* Active: balance still outstanding after an admin-override checkout */
                          <div
                            className="mt-1.5 inline-flex items-center gap-1 text-[10.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-300 px-2 py-0.5 rounded-full cursor-default"
                            title={`Admin override by ${b.checkoutOverride.by} · Reason: ${b.checkoutOverride.reason}`}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3 flex-shrink-0">
                              <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                              <path d="M12 9v4M12 17h.01"/>
                            </svg>
                            Due at checkout
                          </div>
                        ) : (
                          /* Settled: balance cleared after checkout — show quiet history note only */
                          <div
                            className="mt-1.5 inline-flex items-center gap-1 text-[10.5px] font-medium text-slate-400 bg-slate-50 border border-slate-200 px-2 py-0.5 rounded-full cursor-default"
                            title={`Override by ${b.checkoutOverride.by} · "${b.checkoutOverride.reason}" · Balance later settled in full`}
                          >
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3 flex-shrink-0">
                              <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
                            </svg>
                            Settled · was overdue
                          </div>
                        )
                      )}
                    </td>

                    {/* Total Amount */}
                    <td className="px-3 py-8 font-semibold text-slate-800 whitespace-nowrap text-right tabular-nums hidden 2xl:table-cell">
                      ৳{b.totalAmount.toLocaleString()}
                    </td>

                    {/* Amount Paid */}
                    <td className="px-3 py-8 whitespace-nowrap text-right tabular-nums hidden 2xl:table-cell">
                      <span className={`font-semibold ${b.amountPaid > 0 ? "text-emerald-700" : "text-slate-400"}`}>
                        {b.amountPaid > 0 ? `৳${b.amountPaid.toLocaleString()}` : "—"}
                      </span>
                    </td>

                    {/* Due Amount */}
                    <td className="px-3 py-8 whitespace-nowrap text-right tabular-nums">
                      {due > 0 ? (
                        <span className="font-semibold text-rose-600">৳{due.toLocaleString()}</span>
                      ) : (
                        <span className="text-slate-400 text-[12px]">—</span>
                      )}
                    </td>

                    {/* Payment Status badge */}
                    <td className="px-3 py-8">
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-semibold whitespace-nowrap ${paymentBadge(b.payment)}`}>
                        <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${paymentDot(b.payment)}`} />
                        {b.payment}
                      </span>
                    </td>

                    {/* Action — FINAL FORM (2026-09-06, user-chosen): the two
                        state-appropriate pills stay visible, stacked; the four
                        secondary actions live in the "⋯" menu (vertical
                        dropdown, one item per line with icons — the rework-#2
                        kebab, restored). Same handlers throughout. */}
                    <td className="px-3 py-8">
                      <div className="flex items-start gap-1.5">
                        <div className="flex flex-col gap-1.5 items-start">

                          {/* ── Booking workflow: Check In → Check Out ── */}
                          {action && (
                            <button
                              onClick={isFutureCheckIn ? undefined : () => handleWorkflowAction(b, action.next)}
                              disabled={isFutureCheckIn}
                              title={isFutureCheckIn ? `Check-in available on ${b.checkIn}` : undefined}
                              className={`text-[11.5px] font-semibold border px-3 py-2 rounded-lg whitespace-nowrap
                                ${isFutureCheckIn ? "opacity-50 cursor-not-allowed" : "transition-colors"} ${action.style}`}
                            >
                              {action.label}
                            </button>
                          )}

                          {/* ── Add Payment (staff: checked-in only; admin always, warned) ── */}
                          {due > 0 && b.status !== "Checked Out" && (() => {
                            const checkedIn = b.status === "Checked In";
                            if (!isAdmin && !checkedIn) {
                              return (
                                <p className="text-[10.5px] text-slate-400 italic leading-tight">
                                  Payment available<br/>after check-in
                                </p>
                              );
                            }
                            const warnAdmin = isAdmin && !checkedIn;
                            return (
                              <button
                                onClick={() => openPayModal(b)}
                                title={warnAdmin ? "Guest not yet checked in — verify before recording" : undefined}
                                className={`inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-3 py-2 rounded-lg transition-colors whitespace-nowrap ${
                                  warnAdmin
                                    ? "text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100"
                                    : "text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100"
                                }`}
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3">
                                  <path d="M12 5v14M5 12h14"/>
                                </svg>
                                Add Payment
                              </button>
                            );
                          })()}

                          {/* Transient SMS outcome — visible after the menu closes */}
                          {smsStatusText(smsResend.get(b.id)) && (
                            <p className={`text-[10.5px] leading-tight ${smsResend.get(b.id) === "sent" ? "text-emerald-600" : "text-amber-600"}`}>
                              {smsStatusText(smsResend.get(b.id))}
                            </p>
                          )}
                        </div>

                        {/* ── "⋯" menu — Resend SMS / Documents / Timeline / Edit / Cancel ── */}
                        <div className="relative">
                          <button
                            onClick={e => { e.stopPropagation(); setActionMenuFor(prev => prev === b.id ? null : b.id); }}
                            title="More actions"
                            className={`w-9 h-9 flex items-center justify-center rounded-full border text-[17px] font-extrabold leading-none cursor-pointer transition-colors ${
                              actionMenuFor === b.id
                                ? "text-indigo-700 bg-indigo-100 border-indigo-300"
                                : "text-indigo-500 bg-indigo-50 border-indigo-200 hover:bg-indigo-100 hover:text-indigo-700"
                            }`}
                          >
                            {/* Inline SVG, not the ⋯ glyph: uncovered codepoints fall back
                                to arbitrary system fonts (U+22EF rendered as a CJK char on
                                one device, Dec 6). Icons are SVG only. */}
                            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="w-[18px] h-[18px]"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
                          </button>
                          {actionMenuFor === b.id && (
                            <div
                              data-action-menu
                              className="absolute right-0 top-8 z-40 w-48 bg-white border border-slate-200 rounded-xl shadow-lg py-1"
                              onClick={e => e.stopPropagation()}
                            >
                              <button
                                onClick={() => { handleResendSms(b.id); setActionMenuFor(null); }}
                                disabled={smsResend.get(b.id) === "sending"}
                                className="w-full flex items-center gap-2 text-left px-3 py-2 text-[12px] font-medium text-slate-600 hover:bg-sky-50 hover:text-sky-700 transition-colors disabled:opacity-50"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5 flex-shrink-0">
                                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
                                </svg>
                                {smsResend.get(b.id) === "sending" ? "Sending SMS…" : "Resend SMS"}
                              </button>
                              <button
                                onClick={() => { openDocsModal(b); setActionMenuFor(null); }}
                                className="w-full flex items-center gap-2 text-left px-3 py-2 text-[12px] font-medium text-slate-600 hover:bg-violet-50 hover:text-violet-700 transition-colors"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                                  <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                                  <path d="M14 2v6h6M16 13H8M16 17H8M10 9H8"/>
                                </svg>
                                Documents
                              </button>
                              <button
                                onClick={() => { setTimelineModal(b); setActionMenuFor(null); }}
                                className="w-full flex items-center gap-2 text-left px-3 py-2 text-[12px] font-medium text-slate-600 hover:bg-amber-50 hover:text-amber-700 transition-colors"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                                  <circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>
                                </svg>
                                Timeline
                              </button>
                              {(b.status === "Confirmed" || b.status === "Checked In") && (
                                <button
                                  onClick={() => { setEditTarget(b); setActionMenuFor(null); }}
                                  className="w-full flex items-center gap-2 text-left px-3 py-2 text-[12px] font-medium text-slate-600 hover:bg-violet-50 hover:text-violet-700 transition-colors"
                                >
                                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5 flex-shrink-0">
                                    <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/>
                                    <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/>
                                  </svg>
                                  Edit
                                </button>
                              )}
                              {b.status === "Confirmed" && b.rooms.every(r => r.status === "Confirmed") && (
                                <button
                                  onClick={() => { openCancelBookingModal(b); setActionMenuFor(null); }}
                                  className="w-full flex items-center gap-2 text-left px-3 py-2 text-[12px] font-medium text-rose-500 hover:bg-rose-50 hover:text-rose-700 transition-colors"
                                >
                                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                                    <circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>
                                  </svg>
                                  Cancel Booking
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>

                  {/* ── Inline room-detail drawer ─────────────────────── */}
                  {expandedBookingId === b.id && (
                    <tr>
                      <td colSpan={10} className="px-0 pt-0 pb-0">
                        <div className="bg-slate-50/70 border-t border-slate-100 px-6 py-3">
                          {/* Header strip */}
                          <div className="flex items-center gap-2 flex-wrap mb-2 pb-2 border-b border-slate-100">
                            <span className="text-[11.5px] font-semibold text-slate-700 font-mono">{b.id}</span>
                            <span className="text-slate-300">·</span>
                            <span className="text-[11.5px] text-slate-500">{b.rooms.length} rooms</span>
                            <span className="text-slate-300">·</span>
                            <span className="text-[11.5px] font-semibold text-slate-700">৳{b.totalAmount.toLocaleString()}</span>
                            {/* + Add Room button (confirmed / checked-in bookings only) */}
                            {(b.status === "Confirmed" || b.status === "Checked In") && (
                              <button
                                type="button"
                                onClick={() => openBlockDialog(b.id, localTodayISO(), latestBlockingCheckout(b))}
                                className="ml-auto inline-flex items-center gap-1 text-[11px] font-semibold text-violet-600 hover:text-violet-800 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-2 py-0.5 rounded-md transition-colors"
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3"><path d="M12 5v14M5 12h14"/></svg>
                                Add Room
                              </button>
                            )}
                          </div>
                          {/* Per-room list */}
                          {showBulkCheckboxes && (
                            <div className="flex items-center gap-2 py-1.5 mb-1">
                              <input
                                type="checkbox"
                                checked={confirmedRoomsInBooking.every(rm => getBulkSelection(b.id).has(rm.id))}
                                ref={el => {
                                  if (el) {
                                    const sel = getBulkSelection(b.id);
                                    const someSelected = confirmedRoomsInBooking.some(rm => sel.has(rm.id));
                                    const allSelected  = confirmedRoomsInBooking.every(rm => sel.has(rm.id));
                                    el.indeterminate = someSelected && !allSelected;
                                  }
                                }}
                                onChange={() => toggleAllEligibleRooms(b.id, confirmedRoomsInBooking.map(rm => rm.id))}
                                aria-label={`Select all confirmed rooms in booking ${b.id}`}
                                className="w-3.5 h-3.5 accent-emerald-600 cursor-pointer"
                              />
                              <span className="text-[11px] text-slate-500 select-none">Select all eligible</span>
                            </div>
                          )}
                          <div className="divide-y divide-slate-100">
                            {b.rooms.map(r => {
                              const subtotal = r.bookingRate * r.nights;
                              const isActive = r.status === "Confirmed" || r.status === "Checked In";
                              const isEligible = r.status === "Confirmed";
                              const isSelected = getBulkSelection(b.id).has(r.id);
                              const isFutureRoomCheckIn = !canCheckInToday(r.checkInISO);
                              return (
                                <div key={r.id} className="flex items-center gap-3 py-2 flex-wrap">
                                  {showBulkCheckboxes && (
                                    <input
                                      type="checkbox"
                                      checked={isSelected}
                                      disabled={!isEligible}
                                      onChange={() => toggleRoomBulkSelection(b.id, r.id)}
                                      aria-label={`Select Room ${r.roomNumber} for bulk check-in`}
                                      className="w-3.5 h-3.5 accent-emerald-600 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                                    />
                                  )}
                                  <span className="text-[13px] font-semibold text-slate-800 w-20 shrink-0">Room {r.roomNumber}</span>
                                  <span className="text-[10.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded whitespace-nowrap">{catDisplay(r.roomCategory)}</span>
                                  {/* Per-room status badge */}
                                  <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap ${
                                    r.status === "Confirmed"          ? "bg-sky-50 text-sky-700 border border-sky-200" :
                                    r.status === "Checked In"         ? "bg-emerald-50 text-emerald-700 border border-emerald-200" :
                                    r.status === "Checked Out"        ? "bg-slate-100 text-slate-500 border border-slate-200" :
                                    r.status === "Checked Out Early"  ? "bg-orange-50 text-orange-700 border border-orange-200" :
                                    r.status === "Cancelled"          ? "bg-rose-50 text-rose-600 border border-rose-200" :
                                    "bg-slate-50 text-slate-500 border border-slate-200"
                                  }`}>{r.status}</span>
                                  <span className="text-[11.5px] text-slate-500 flex-1 whitespace-nowrap">{r.checkIn} → {r.checkOut} <span className="text-slate-400">· {r.nights} nt</span></span>
                                  <span className="text-[11px] text-slate-400 whitespace-nowrap">৳{r.bookingRate.toLocaleString()}/nt</span>
                                  <span className="text-[12px] font-semibold text-slate-700 whitespace-nowrap w-20 text-right">৳{subtotal.toLocaleString()}</span>
                                  {/* Per-room action buttons */}
                                  {isActive && (
                                    <div className="flex items-center gap-1 ml-1">
                                      {r.status === "Confirmed" && (
                                        <button
                                          type="button"
                                          onClick={isFutureRoomCheckIn ? undefined : () => ctxCheckinBookingRoom(r.id)}
                                          disabled={isFutureRoomCheckIn}
                                          title={isFutureRoomCheckIn ? `Check-in available on ${r.checkIn}` : undefined}
                                          className={`text-[10.5px] font-semibold border px-2 py-0.5 rounded whitespace-nowrap ${
                                            isFutureRoomCheckIn
                                              ? "opacity-50 cursor-not-allowed text-emerald-700 bg-emerald-50 border-emerald-300"
                                              : "text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border-emerald-300 transition-colors"
                                          }`}
                                        >Check In</button>
                                      )}
                                      {r.status === "Confirmed" && (
                                        <button
                                          type="button"
                                          onClick={() => openCancelRoomModal(b, r)}
                                          className="text-[10.5px] font-semibold text-rose-600 hover:text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                        >Cancel</button>
                                      )}
                                      {r.status === "Checked In" && (() => {
                                        const t = calcCheckoutTiming(r.checkOutISO ?? "", new Date());
                                        return t.status === "early" ? (
                                          <button
                                            type="button"
                                            onClick={() => openCancelRoomModal(b, r)}
                                            className="text-[10.5px] font-semibold text-orange-600 hover:text-orange-800 bg-orange-50 hover:bg-orange-100 border border-orange-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                          >Early Out</button>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => openCheckoutRoomModal(b, r)}
                                            className="text-[10.5px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                          >Check Out</button>
                                        );
                                      })()}
                                      <button
                                        type="button"
                                        onClick={() => openExtendRoomModal(b, r)}
                                        className="text-[10.5px] font-semibold text-violet-600 hover:text-violet-800 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                      >Extend</button>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {getBulkSelection(b.id).size > 0 && (
                            <div className="flex items-center justify-between gap-3 mt-3 pt-2.5 border-t border-slate-200 bg-emerald-50/60 px-3 py-2 rounded-md">
                              <span className="text-[11.5px] font-semibold text-slate-700">
                                {getBulkSelection(b.id).size} room{getBulkSelection(b.id).size > 1 ? "s" : ""} selected
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => setBulkCheckinSelection(prev => { const next = { ...prev }; delete next[b.id]; return next; })}
                                  className="text-[10.5px] font-semibold text-slate-600 hover:text-slate-800 bg-white hover:bg-slate-100 border border-slate-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                >Clear</button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setBulkCheckinModal({
                                      open: true,
                                      bookingId: b.id,
                                      roomIds: Array.from(getBulkSelection(b.id)),
                                      forceFuture: false,
                                      status: "idle",
                                      failures: [],
                                      errorMessage: null,
                                    });
                                  }}
                                  className="text-[10.5px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                >Check In Selected ({getBulkSelection(b.id).size})</button>
                              </div>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {filteredBookings.length > 0 && (
          <div className="px-5 py-3 border-t border-slate-100 bg-slate-50 flex items-center justify-between gap-4 flex-wrap">
            {/* Left — count summary */}
            <p className="text-[12px] text-slate-400 shrink-0">
              Showing {(currentPage - 1) * PAGE_SIZE + 1}–{Math.min(currentPage * PAGE_SIZE, filteredBookings.length)} of {filteredBookings.length} booking{filteredBookings.length !== 1 ? "s" : ""}
            </p>

            {/* Right — page controls (hidden when only 1 page) */}
            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                {/* Prev */}
                <button
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  disabled={currentPage === 1}
                  className="px-2.5 py-1.5 text-[12px] font-medium rounded-md border border-slate-200 text-slate-600
                    hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition"
                >
                  ← Prev
                </button>

                {/* Page number buttons with ellipsis for >7 pages */}
                {(() => {
                  const pages: (number | "…")[] = [];
                  if (totalPages <= 7) {
                    for (let i = 1; i <= totalPages; i++) pages.push(i);
                  } else {
                    pages.push(1);
                    if (currentPage > 3) pages.push("…");
                    for (let i = Math.max(2, currentPage - 1); i <= Math.min(totalPages - 1, currentPage + 1); i++)
                      pages.push(i);
                    if (currentPage < totalPages - 2) pages.push("…");
                    pages.push(totalPages);
                  }
                  return pages.map((p, i) =>
                    p === "…" ? (
                      <span key={`ellipsis-${i}`} className="px-1.5 text-[12px] text-slate-400 select-none">…</span>
                    ) : (
                      <button
                        key={p}
                        onClick={() => setCurrentPage(p as number)}
                        className={`min-w-[30px] px-2 py-1.5 text-[12px] font-medium rounded-md border transition
                          ${currentPage === p
                            ? "bg-amber-500 border-amber-500 text-white"
                            : "border-slate-200 text-slate-600 hover:bg-slate-100"}`}
                      >
                        {p}
                      </button>
                    )
                  );
                })()}

                {/* Next */}
                <button
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  disabled={currentPage === totalPages}
                  className="px-2.5 py-1.5 text-[12px] font-medium rounded-md border border-slate-200 text-slate-600
                    hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition"
                >
                  Next →
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* close BOOKINGS VIEW wrapper */}
      </>
      )}

      {/* ══════════════════════════════════════════════════════
          OUTSTANDING DUES VIEW
          Summary stat cards → filter tabs → dues table
      ══════════════════════════════════════════════════════ */}
      {pageView === "dues" && (
        <>

          {/* ── Warning banner — reflects the RANGED set ───────── */}
          {rangedDueBookings.length > 0 && (
            <div className="flex items-center gap-3 bg-rose-50 border border-rose-200 rounded-xl px-5 py-3.5">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-5 h-5 text-rose-500 flex-shrink-0">
                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                <path d="M12 9v4M12 17h.01"/>
              </svg>
              <p className="text-[13px] font-medium text-rose-800">
                <span className="font-bold">{rangedDueBookings.length} booking{rangedDueBookings.length !== 1 ? "s" : ""}</span>{" "}
                {duePreset === "all" ? "have outstanding balances totalling" : "have dues on stays in range totalling"}{" "}
                <span className="font-bold">৳{totalOutstanding.toLocaleString()}</span>. Use "Add Payment" on each row to record payments received.
              </p>
            </div>
          )}

          {/* ── Stay-overlap range filter ──────────────────────── */}
          <div className="flex flex-wrap items-center gap-3 bg-white border border-slate-200 rounded-xl px-4 py-3 shadow-sm">
            <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Stays in range</span>
            <div className="inline-flex flex-wrap rounded-lg bg-slate-100 p-0.5">
              {([["all","All"],["today","Today"],["7d","Last 7"],["30d","Last 30"],["month","This Month"],["custom","Custom"]] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => key === "custom" ? setDuePreset("custom") : applyDuePreset(key)}
                  className={`px-3 py-1.5 rounded-md text-[12.5px] font-semibold transition-colors ${
                    duePreset === key ? "bg-white text-slate-900 shadow-sm" : "text-slate-500 hover:text-slate-700"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            {duePreset === "custom" && (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="date"
                  value={dueFromISO}
                  max={dueToISO || undefined}
                  onChange={e => setDueFromISO(e.target.value)}
                  className="px-2.5 py-1.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-rose-300"
                />
                <span className="text-[12px] text-slate-400">to</span>
                <input
                  type="date"
                  value={dueToISO}
                  min={dueFromISO || undefined}
                  onChange={e => setDueToISO(e.target.value)}
                  className="px-2.5 py-1.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-rose-300"
                />
              </div>
            )}
            {duePreset !== "all" && (
              <span className="ml-auto text-[11.5px] text-slate-400">
                stay span overlaps {dueFromISO || "…"} – {dueToISO || "…"}
              </span>
            )}
          </div>

          {/* ── Summary stat cards — one per bucket, ranged ────── */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">

            {/* Total Outstanding */}
            <div className="bg-white border border-rose-200 rounded-xl px-5 py-4 shadow-sm">
              <p className="text-[11px] font-semibold text-rose-400 uppercase tracking-wider mb-1.5">
                {duePreset === "all" ? "Total Outstanding" : "Dues on Stays in Range"}
              </p>
              <p className="text-[26px] font-bold text-rose-600 leading-none">৳{totalOutstanding.toLocaleString()}</p>
              <p className="text-[11.5px] text-slate-400 mt-1.5">across {rangedDueBookings.length} booking{rangedDueBookings.length !== 1 ? "s" : ""}</p>
            </div>

            {/* Upcoming with due */}
            <div className="bg-white border border-sky-200 rounded-xl px-5 py-4 shadow-sm">
              <p className="text-[11px] font-semibold text-sky-500 uppercase tracking-wider mb-1.5">Upcoming With Due</p>
              <p className="text-[26px] font-bold text-sky-600 leading-none">{dueBuckets.upcomingCount}</p>
              <p className="text-[11.5px] text-slate-400 mt-1.5">
                ৳{dueBuckets.upcomingSum.toLocaleString()}
                {dueBuckets.upcomingStale > 0 && (
                  <span className="text-amber-600 font-semibold"> · ⚠ {dueBuckets.upcomingStale} check-in passed</span>
                )}
              </p>
            </div>

            {/* Checked-in with due */}
            <div className="bg-white border border-amber-200 rounded-xl px-5 py-4 shadow-sm">
              <p className="text-[11px] font-semibold text-amber-500 uppercase tracking-wider mb-1.5">Checked-In With Due</p>
              <p className="text-[26px] font-bold text-amber-600 leading-none">{dueBuckets.checkedInCount}</p>
              <p className="text-[11.5px] text-slate-400 mt-1.5">৳{dueBuckets.checkedInSum.toLocaleString()} · guests in-house now</p>
            </div>

            {/* Checked-out with due */}
            <div className="bg-white border border-rose-200 rounded-xl px-5 py-4 shadow-sm">
              <p className="text-[11px] font-semibold text-rose-400 uppercase tracking-wider mb-1.5">Checked-Out With Due</p>
              <p className="text-[26px] font-bold text-rose-600 leading-none">{dueBuckets.checkedOutCount}</p>
              <p className="text-[11.5px] text-slate-400 mt-1.5">
                ৳{dueBuckets.checkedOutSum.toLocaleString()}
                {dueBuckets.overrideCount > 0 ? ` · ${dueBuckets.overrideCount} via override` : ""}
              </p>
            </div>
          </div>

          {/* ── Filter tabs — four mutually exclusive buckets ───── */}
          <div className="flex items-center gap-1 bg-white border border-slate-200 rounded-xl p-1 w-fit shadow-sm">
            {([
              { key: "all"        as const, label: "All Due",     count: rangedDueBookings.length    },
              { key: "upcoming"   as const, label: "Upcoming",    count: dueBuckets.upcomingCount    },
              { key: "checkedin"  as const, label: "Checked-In",  count: dueBuckets.checkedInCount   },
              { key: "checkedout" as const, label: "Checked-Out", count: dueBuckets.checkedOutCount  },
            ]).map(f => (
              <button
                key={f.key}
                onClick={() => setDueFilter(f.key)}
                className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-colors ${
                  dueFilter === f.key
                    ? "bg-slate-900 text-white shadow-sm"
                    : "text-slate-500 hover:text-slate-700 hover:bg-slate-50"
                }`}
              >
                {f.label}
                <span className={`text-[11px] font-bold px-1.5 py-0.5 rounded-full ${
                  dueFilter === f.key ? "bg-white/20 text-white" : "bg-slate-100 text-slate-500"
                }`}>
                  {f.count}
                </span>
              </button>
            ))}
          </div>

          {/* ── Outstanding Dues Table ─────────────────────────── */}
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
            {/* Same bounded viewport + sticky header as the main bookings table. */}
            <div className="overflow-auto overscroll-x-contain md:max-h-[calc(100vh-22rem)]">
              <table className="w-full table-fixed text-[13px]">
                <thead className="sticky top-0 z-20">
                  <tr className="bg-rose-50 border-b border-rose-100">
                    {([
                      { h: "ID",            cls: "text-left w-[64px]"  },
                      { h: "Primary Guest", cls: "text-left w-[150px]" },
                      { h: "Room",          cls: "text-left w-[130px]" },
                      { h: "Stay",          cls: "text-left w-[150px]" },
                      { h: "Status",        cls: "text-left w-[120px]" },
                      { h: "Total",         cls: "text-right w-[90px] hidden 2xl:table-cell" },
                      { h: "Paid",          cls: "text-right w-[90px] hidden 2xl:table-cell" },
                      { h: "Method",        cls: "text-left w-[100px] hidden 2xl:table-cell"  },
                      { h: "Due",           cls: "text-right w-[96px]" },
                      { h: "Payment",       cls: "text-left w-[104px]" },
                      { h: "Action",        cls: "text-left w-[140px]" },
                    ]).map(({ h, cls }) => (
                      <th key={h} className={`${cls} px-4 py-3 text-[11px] font-semibold text-rose-400 uppercase tracking-wider whitespace-nowrap bg-rose-50 shadow-[0_1px_0_0_#ffe4e6]`}>
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200">
                  {filteredDueBookings.length === 0 ? (
                    <tr>
                      <td colSpan={11} className="px-5 py-14 text-center">
                        <div className="flex flex-col items-center gap-2">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="w-10 h-10 text-slate-200">
                            <path d="M9 12l2 2 4-4M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
                          </svg>
                          <p className="text-[14px] font-semibold text-slate-400">All clear!</p>
                          <p className="text-[12.5px] text-slate-300">No outstanding dues match this filter.</p>
                        </div>
                      </td>
                    </tr>
                  ) : filteredDueBookings.map(b => {
                    const due       = calcTrueDue(b);
                    const isHighDue = due >= HIGH_DUE_THRESHOLD;
                    const confirmedRoomsInBooking = b.rooms.filter(rm => rm.status === "Confirmed");
                    const showBulkCheckboxes = confirmedRoomsInBooking.length >= 2;
                    return (
                      <Fragment key={b.id}>
                      <tr
                        className={`transition-colors ${
                          isHighDue
                            ? "bg-rose-50/50 hover:bg-rose-50/80"
                            : "hover:bg-slate-50/70"
                        }`}
                      >

                        {/* ID — BK- de-emphasized, number prominent */}
                        <td className="px-3 py-8">
                          <span className="font-mono text-[11.5px] whitespace-nowrap">
                            <span className="text-slate-300">BK-</span>
                            <span className="text-slate-500 font-semibold">{b.id.replace(/^BK-/, "")}</span>
                          </span>
                        </td>

                        {/* Primary Guest */}
                        <td className="px-3 py-8">
                          <div className="flex items-center gap-2.5">
                            <div className={`w-7 h-7 rounded-full flex items-center justify-center flex-shrink-0 text-[10px] font-bold ${avatarColor(b.guestName)}`}>
                              {initials(b.guestName)}
                            </div>
                            <div>
                              <p className="font-semibold text-slate-800 truncate">{b.guestName}</p>
                              {b.phone && b.phone !== "—" && (
                                <p className="text-[11px] text-slate-400 truncate mt-1">{b.phone}</p>
                              )}
                            </div>
                          </div>
                        </td>

                        {/* Room — multi-room cells toggle an inline detail row */}
                        {(() => {
                          const { top, sub } = roomCellDisplay(b.rooms, catDisplay);
                          const expanded = expandedBookingId === b.id;
                          return (
                            <td
                              className="px-3 py-8 cursor-pointer select-none"
                              onClick={() => toggleExpandedBooking(b.id)}
                            >
                              <div className="flex items-center gap-1">
                                <p className="font-semibold text-slate-800 truncate">{top}</p>
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={`w-3 h-3 text-slate-400 ml-0.5 flex-shrink-0 transition-transform ${expanded ? "rotate-180" : ""}`}>
                                  <path d="M6 9l6 6 6-6"/>
                                </svg>
                              </div>
                              {sub && <p className="text-[11px] text-slate-400 mt-1">{sub}</p>}
                            </td>
                          );
                        })()}

                        {/* Stay — dates + nights merged; full dates in the tooltip */}
                        <td className="px-3 py-8 text-[12.5px] text-slate-600 whitespace-nowrap" title={`${b.checkIn} → ${b.checkOut}`}>
                          {b.checkIn.replace(/, \d{4}$/, "")} → {b.checkOut.replace(/, \d{4}$/, "")}
                          <span className="text-slate-400 text-[12px]"> · {b.nights}nt</span>
                        </td>

                        {/* Booking Status + stale / override warning badges */}
                        <td className="px-3 py-8">
                          <span className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11.5px] font-semibold whitespace-nowrap ${statusBadge(b.status)}`}>
                            {b.status}
                          </span>
                          {isStaleConfirmed(b) && (
                            <div
                              className="mt-1.5 inline-flex items-center gap-1 text-[10.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-300 px-2 py-0.5 rounded-full cursor-default"
                              title={`Still Confirmed but the check-in date (${b.checkIn}) has passed — chase or resolve.`}
                            >
                              ⚠ check-in date passed
                            </div>
                          )}
                          {b.checkoutOverride?.used && (
                            <div
                              className="mt-1.5 inline-flex items-center gap-1 text-[10.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-300 px-2 py-0.5 rounded-full cursor-default"
                              title={`Admin override by ${b.checkoutOverride.by} · Reason: ${b.checkoutOverride.reason}`}
                            >
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3 flex-shrink-0">
                                <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                                <path d="M12 9v4M12 17h.01"/>
                              </svg>
                              Due at checkout
                            </div>
                          )}
                        </td>

                        {/* Total */}
                        <td className="px-3 py-8 font-semibold text-slate-800 whitespace-nowrap text-right tabular-nums hidden 2xl:table-cell">
                          ৳{b.totalAmount.toLocaleString()}
                        </td>

                        {/* Paid */}
                        <td className="px-3 py-8 whitespace-nowrap text-right tabular-nums hidden 2xl:table-cell">
                          <span className={`font-semibold ${b.amountPaid > 0 ? "text-emerald-700" : "text-slate-400"}`}>
                            {b.amountPaid > 0 ? `৳${b.amountPaid.toLocaleString()}` : "—"}
                          </span>
                        </td>

                        {/* Last Payment Method */}
                        <td className="px-3 py-8 whitespace-nowrap hidden 2xl:table-cell">
                          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-600">
                            {formatPaymentMethod(b.lastPaymentMethod)}
                          </span>
                        </td>

                        {/* Due — flame icon when ≥ HIGH_DUE_THRESHOLD */}
                        <td className="px-3 py-8 whitespace-nowrap text-right tabular-nums">
                          <div className="flex items-center gap-1 justify-end">
                            {isHighDue && (
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-rose-500 flex-shrink-0">
                                <path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 002.5 3z"/>
                              </svg>
                            )}
                            <span className={`font-bold ${isHighDue ? "text-rose-600 text-[14px]" : "text-rose-500"}`}>
                              ৳{due.toLocaleString()}
                            </span>
                          </div>
                        </td>

                        {/* Payment Status */}
                        <td className="px-3 py-8">
                          <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11.5px] font-semibold whitespace-nowrap ${paymentBadge(b.payment)}`}>
                            <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${paymentDot(b.payment)}`} />
                            {b.payment}
                          </span>
                        </td>

                        {/* Override column removed (2026-08-26 layout rework) — the
                            Status cell above already renders the override badge with
                            the same by/reason tooltip; the column was duplication. */}

                        {/* Add Payment — same rule as booking row: staff only when Checked In */}
                        <td className="px-3 py-8">
                          {(() => {
                            const checkedIn = b.status === "Checked In";
                            if (!isAdmin && !checkedIn) {
                              return (
                                <p className="text-[10.5px] text-slate-400 italic leading-tight">
                                  Payment after<br/>check-in
                                </p>
                              );
                            }
                            const warnAdmin = isAdmin && !checkedIn;
                            return (
                              <button
                                onClick={() => openPayModal(b)}
                                title={warnAdmin ? "Guest not yet checked in — verify before recording" : undefined}
                                className={`inline-flex items-center gap-1.5 text-[11.5px] font-semibold px-3 py-1.5 rounded-lg transition-colors whitespace-nowrap ${
                                  warnAdmin
                                    ? "text-amber-700 bg-amber-50 border border-amber-200 hover:bg-amber-100"
                                    : "text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100"
                                }`}
                              >
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3">
                                  <path d="M12 5v14M5 12h14"/>
                                </svg>
                                Add Payment
                              </button>
                            );
                          })()}
                        </td>
                      </tr>

                      {/* ── Inline room-detail drawer ───────────────────── */}
                      {expandedBookingId === b.id && (
                        <tr>
                          <td colSpan={11} className="px-0 pt-0 pb-0">
                            <div className="bg-slate-50/70 border-t border-slate-100 px-6 py-3">
                              {/* Header strip */}
                              <div className="flex items-center gap-2 flex-wrap mb-2 pb-2 border-b border-slate-100">
                                <span className="text-[11.5px] font-semibold text-slate-700 font-mono">{b.id}</span>
                                <span className="text-slate-300">·</span>
                                <span className="text-[11.5px] text-slate-500">{b.rooms.length} rooms</span>
                                <span className="text-slate-300">·</span>
                                <span className="text-[11.5px] font-semibold text-slate-700">৳{b.totalAmount.toLocaleString()}</span>
                                {(b.status === "Confirmed" || b.status === "Checked In") && (
                                  <button
                                    type="button"
                                    onClick={() => openBlockDialog(b.id, localTodayISO(), latestBlockingCheckout(b))}
                                    className="ml-auto inline-flex items-center gap-1 text-[11px] font-semibold text-violet-600 hover:text-violet-800 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-2 py-0.5 rounded-md transition-colors"
                                  >
                                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3 h-3"><path d="M12 5v14M5 12h14"/></svg>
                                    Add Room
                                  </button>
                                )}
                              </div>
                              {/* Per-room list */}
                              {showBulkCheckboxes && (
                                <div className="flex items-center gap-2 py-1.5 mb-1">
                                  <input
                                    type="checkbox"
                                    checked={confirmedRoomsInBooking.every(rm => getBulkSelection(b.id).has(rm.id))}
                                    ref={el => {
                                      if (el) {
                                        const sel = getBulkSelection(b.id);
                                        const someSelected = confirmedRoomsInBooking.some(rm => sel.has(rm.id));
                                        const allSelected  = confirmedRoomsInBooking.every(rm => sel.has(rm.id));
                                        el.indeterminate = someSelected && !allSelected;
                                      }
                                    }}
                                    onChange={() => toggleAllEligibleRooms(b.id, confirmedRoomsInBooking.map(rm => rm.id))}
                                    aria-label={`Select all confirmed rooms in booking ${b.id}`}
                                    className="w-3.5 h-3.5 accent-emerald-600 cursor-pointer"
                                  />
                                  <span className="text-[11px] text-slate-500 select-none">Select all eligible</span>
                                </div>
                              )}
                              <div className="divide-y divide-slate-100">
                                {b.rooms.map(r => {
                                  const subtotal = r.bookingRate * r.nights;
                                  const isActive = r.status === "Confirmed" || r.status === "Checked In";
                                  const isEligible = r.status === "Confirmed";
                                  const isSelected = getBulkSelection(b.id).has(r.id);
                                  const isFutureRoomCheckIn = !canCheckInToday(r.checkInISO);
                                  return (
                                    <div key={r.id} className="flex items-center gap-3 py-2 flex-wrap">
                                      {showBulkCheckboxes && (
                                        <input
                                          type="checkbox"
                                          checked={isSelected}
                                          disabled={!isEligible}
                                          onChange={() => toggleRoomBulkSelection(b.id, r.id)}
                                          aria-label={`Select Room ${r.roomNumber} for bulk check-in`}
                                          className="w-3.5 h-3.5 accent-emerald-600 cursor-pointer disabled:opacity-30 disabled:cursor-not-allowed"
                                        />
                                      )}
                                      <span className="text-[13px] font-semibold text-slate-800 w-20 shrink-0">Room {r.roomNumber}</span>
                                      <span className="text-[10.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded whitespace-nowrap">{catDisplay(r.roomCategory)}</span>
                                      <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap ${
                                        r.status === "Confirmed"          ? "bg-sky-50 text-sky-700 border border-sky-200" :
                                        r.status === "Checked In"         ? "bg-emerald-50 text-emerald-700 border border-emerald-200" :
                                        r.status === "Checked Out"        ? "bg-slate-100 text-slate-500 border border-slate-200" :
                                        r.status === "Checked Out Early"  ? "bg-orange-50 text-orange-700 border border-orange-200" :
                                        r.status === "Cancelled"          ? "bg-rose-50 text-rose-600 border border-rose-200" :
                                        "bg-slate-50 text-slate-500 border border-slate-200"
                                      }`}>{r.status}</span>
                                      <span className="text-[11.5px] text-slate-500 flex-1 whitespace-nowrap">{r.checkIn} → {r.checkOut} <span className="text-slate-400">· {r.nights} nt</span></span>
                                      <span className="text-[11px] text-slate-400 whitespace-nowrap">৳{r.bookingRate.toLocaleString()}/nt</span>
                                      <span className="text-[12px] font-semibold text-slate-700 whitespace-nowrap w-20 text-right">৳{subtotal.toLocaleString()}</span>
                                      {isActive && (
                                        <div className="flex items-center gap-1 ml-1">
                                          {r.status === "Confirmed" && (
                                            <button
                                              type="button"
                                              onClick={isFutureRoomCheckIn ? undefined : () => ctxCheckinBookingRoom(r.id)}
                                              disabled={isFutureRoomCheckIn}
                                              title={isFutureRoomCheckIn ? `Check-in available on ${r.checkIn}` : undefined}
                                              className={`text-[10.5px] font-semibold border px-2 py-0.5 rounded whitespace-nowrap ${
                                                isFutureRoomCheckIn
                                                  ? "opacity-50 cursor-not-allowed text-emerald-700 bg-emerald-50 border-emerald-300"
                                                  : "text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border-emerald-300 transition-colors"
                                              }`}
                                            >Check In</button>
                                          )}
                                          {r.status === "Confirmed" && (
                                            <button
                                              type="button"
                                              onClick={() => openCancelRoomModal(b, r)}
                                              className="text-[10.5px] font-semibold text-rose-600 hover:text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                            >Cancel</button>
                                          )}
                                          {r.status === "Checked In" && (() => {
                                            const t = calcCheckoutTiming(r.checkOutISO ?? "", new Date());
                                            return t.status === "early" ? (
                                              <button
                                                type="button"
                                                onClick={() => openCancelRoomModal(b, r)}
                                                className="text-[10.5px] font-semibold text-orange-600 hover:text-orange-800 bg-orange-50 hover:bg-orange-100 border border-orange-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                              >Early Out</button>
                                            ) : (
                                              <button
                                                type="button"
                                                onClick={() => openCheckoutRoomModal(b, r)}
                                                className="text-[10.5px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                              >Check Out</button>
                                            );
                                          })()}
                                          <button
                                            type="button"
                                            onClick={() => openExtendRoomModal(b, r)}
                                            className="text-[10.5px] font-semibold text-violet-600 hover:text-violet-800 bg-violet-50 hover:bg-violet-100 border border-violet-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                          >Extend</button>
                                        </div>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                              {getBulkSelection(b.id).size > 0 && (
                                <div className="flex items-center justify-between gap-3 mt-3 pt-2.5 border-t border-slate-200 bg-emerald-50/60 px-3 py-2 rounded-md">
                                  <span className="text-[11.5px] font-semibold text-slate-700">
                                    {getBulkSelection(b.id).size} room{getBulkSelection(b.id).size > 1 ? "s" : ""} selected
                                  </span>
                                  <div className="flex items-center gap-2">
                                    <button
                                      type="button"
                                      onClick={() => setBulkCheckinSelection(prev => { const next = { ...prev }; delete next[b.id]; return next; })}
                                      className="text-[10.5px] font-semibold text-slate-600 hover:text-slate-800 bg-white hover:bg-slate-100 border border-slate-200 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                    >Clear</button>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setBulkCheckinModal({
                                          open: true,
                                          bookingId: b.id,
                                          roomIds: Array.from(getBulkSelection(b.id)),
                                          forceFuture: false,
                                          status: "idle",
                                          failures: [],
                                          errorMessage: null,
                                        });
                                      }}
                                      className="text-[10.5px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 px-2 py-0.5 rounded transition-colors whitespace-nowrap"
                                    >Check In Selected ({getBulkSelection(b.id).size})</button>
                                  </div>
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Table footer */}
            <div className="px-5 py-3 border-t border-slate-100 bg-rose-50/30 flex items-center justify-between">
              <p className="text-[12px] text-slate-400">
                Showing {filteredDueBookings.length} of {rangedDueBookings.length} bookings with outstanding dues{duePreset !== "all" ? " on stays in range" : ""}
              </p>
              <p className="text-[12px] font-semibold text-rose-600">
                ৳{filteredDueBookings.reduce((s, b) => s + calcTrueDue(b), 0).toLocaleString()} outstanding in this view
              </p>
            </div>
          </div>

        </>
      )}

      {/* ══════════════════════════════════════════════════════
          CHECKOUT CONFIRMATION MODAL
          Shown for EVERY checkout — no checkout can happen without
          the operator reviewing the full billing summary.
          • Shows: guest info, dates, billing summary (total/paid/due)
          • Additional charge field for damage / extras
          • Final payable = original due + additional charges
          • If finalPayable = 0: "Confirm Check-out" button
          • If finalPayable > 0: warning + admin override section
      ══════════════════════════════════════════════════════ */}
      {checkoutConfirm && (() => {
        const extraChargeAmt     = parseFloat(chargeAmount) || 0;
        const moreDiscountAmtNum = parseFloat(moreDiscountAmt) || 0;
        // Deduction preview follows the PICKED departure date so what the
        // operator sees is what the RPC will write.
        const departISO    = checkoutDepartISO || localTodayISO();
        const departMaxISO = localTodayISO();   // never a future departure
        // Earliest pickable date: the latest check-in among the rooms being
        // checked out — a room can't depart before it started.
        const departMinISO = (checkoutConfirm.rooms ?? [])
          .filter(r => r.status === "Checked In" || r.status === "Confirmed")
          .reduce((m, r) => (r.checkInISO && r.checkInISO > m ? r.checkInISO : m), "");
        const { totalDays: earlyDays, totalAmt: earlyDeductionAmt } =
          calcBookingLevelDeductions(checkoutConfirm.rooms ?? [], isoAtNoon(departISO));
        // BK-1820 fix 3 — the waived deduction is charged back, cancelling
        // the deduction in the preview exactly as the server maths will.
        const waivedAmt                 = waiveDeduction && earlyDeductionAmt > 0 ? earlyDeductionAmt : 0;
        const finalTotal                = checkoutConfirm.totalAmount + extraChargeAmt + waivedAmt;
        const finalPayableBeforeModalPay = finalTotal - earlyDeductionAmt - moreDiscountAmtNum - liveAmountPaid;
        const modalPayAmtNum            = parseFloat(modalPayAmt) || 0;
        const finalPayable              = finalPayableBeforeModalPay - modalPayAmtNum;
        const isOverpayment             = modalPayAmtNum > Math.max(0, finalPayableBeforeModalPay);
        const payStatus                 = derivePaymentStatus(checkoutConfirm.totalAmount, liveAmountPaid, checkoutConfirm.status, checkoutConfirm.extraChargeAmount, checkoutConfirm.additionalDiscountAmount);
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={e => { if (e.target === e.currentTarget) closeCheckoutConfirm(); }}
          >
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-lg overflow-hidden max-h-[90vh] flex flex-col">

              {/* ── Modal header ───────────────────────────────── */}
              <div className={`flex items-center justify-between px-6 py-4 border-b flex-shrink-0 ${
                finalPayable > 0 ? "bg-amber-50 border-amber-200" : "bg-slate-50 border-slate-200"
              }`}>
                <div className="flex items-center gap-2.5">
                  <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${
                    finalPayable > 0 ? "bg-amber-500" : "bg-slate-700"
                  }`}>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-white">
                      <path d="M19 12H5M12 5l7 7-7 7"/>
                    </svg>
                  </div>
                  <div>
                    <h2 className={`text-[14px] font-bold leading-none ${finalPayable > 0 ? "text-amber-900" : "text-slate-800"}`}>
                      Confirm Check-out
                    </h2>
                    <p className={`text-[11.5px] mt-0.5 font-mono ${finalPayable > 0 ? "text-amber-700" : "text-slate-400"}`}>
                      {checkoutConfirm.id}
                    </p>
                  </div>
                </div>
                <button onClick={closeCheckoutConfirm} className={`p-1.5 rounded-lg transition-colors ${
                  finalPayable > 0 ? "text-amber-500 hover:text-amber-800 hover:bg-amber-100" : "text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                }`}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                    <path d="M18 6L6 18M6 6l12 12"/>
                  </svg>
                </button>
              </div>

              {/* ── Scrollable body ─────────────────────────────── */}
              <div className="px-6 py-5 overflow-y-auto flex-1 space-y-5">

                {/* Guest info */}
                <div className="flex items-start gap-3">
                  <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold mt-0.5 ${avatarColor(checkoutConfirm.guestName)}`}>
                    {initials(checkoutConfirm.guestName)}
                  </div>
                  <div>
                    <p className="text-[13.5px] font-semibold text-slate-800">{checkoutConfirm.guestName}</p>
                    {(() => {
                      const activeRooms = checkoutConfirm.rooms?.filter(
                        r => r.status === "Checked In" || r.status === "Confirmed"
                      ) ?? [];
                      if (activeRooms.length <= 1) {
                        return (
                          <p className="text-[12px] text-slate-500">
                            {primaryRoomLabel(checkoutConfirm.rooms ?? [])}{representingRooms(checkoutConfirm.rooms ?? []).length === 1 ? ` · ${catDisplay(checkoutConfirm.roomCategory)}` : ""} · {checkoutConfirm.nights} nt
                          </p>
                        );
                      }
                      return (
                        <p className="text-[12px] text-slate-500">
                          Rooms {activeRooms.map(r => r.roomNumber).join(", ")} · {activeRooms.length} rooms
                        </p>
                      );
                    })()}
                    <p className="text-[12px] text-slate-400">{checkoutConfirm.checkIn} → {checkoutConfirm.checkOut}</p>
                  </div>
                  <span className={`ml-auto flex-shrink-0 text-[11.5px] font-semibold px-2.5 py-0.5 rounded-full ${statusBadge(checkoutConfirm.status)}`}>
                    {checkoutConfirm.status}
                  </span>
                </div>

                {/* ── STAY TIMING ──────────────────────────────────── */}
                {(() => {
                  const t = calcCheckoutTiming(checkoutConfirm.checkOut, checkoutOpenedAt ?? new Date());
                  const isEarly  = t.status === "early";
                  const isOnTime = t.status === "on_time";
                  const isLate   = t.status === "late";
                  return (
                    <div>
                      <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">Stay Timing</p>
                      <div className="bg-slate-50 border border-slate-200 rounded-xl overflow-hidden">
                        <div className="divide-y divide-slate-100">
                          <div className="flex items-center justify-between px-4 py-2">
                            <span className="text-[12.5px] text-slate-500">Check-in</span>
                            <span className="text-[12.5px] font-medium text-slate-700">{checkoutConfirm.checkIn} · 12:00 PM</span>
                          </div>
                          <div className="flex items-center justify-between px-4 py-2">
                            <span className="text-[12.5px] text-slate-500">Scheduled checkout</span>
                            <span className="text-[12.5px] font-medium text-slate-700">{checkoutConfirm.checkOut} · 11:59 AM</span>
                          </div>
                          <div className="flex items-center justify-between px-4 py-2">
                            <span className="text-[12.5px] text-slate-500">Grace period until</span>
                            <span className="text-[12.5px] text-slate-500">{fmtTime(t.graceDeadlineAt)}</span>
                          </div>
                          <div className="flex items-center justify-between px-4 py-2">
                            <span className="text-[12.5px] text-slate-500">Actual checkout</span>
                            <span className="text-[12.5px] font-semibold text-slate-800">
                              {fmtShortDate(t.actualAt)} · {fmtTime(t.actualAt)}
                            </span>
                          </div>
                        </div>
                        <div className={`flex items-center justify-between px-4 py-2.5 border-t ${
                          isEarly  ? "bg-emerald-50 border-emerald-100" :
                          isOnTime ? "bg-sky-50 border-sky-100" :
                                     "bg-amber-50 border-amber-100"
                        }`}>
                          <span className={`text-[12.5px] font-semibold flex items-center gap-1.5 ${
                            isEarly  ? "text-emerald-700" :
                            isOnTime ? "text-sky-700" :
                                       "text-amber-700"
                          }`}>
                            {isEarly  && <><span>✓</span> Early checkout</>}
                            {isOnTime && <><span>✓</span> On time <span className="font-normal text-[11.5px]">(within grace)</span></>}
                            {isLate   && <><span>⚠</span> Late checkout</>}
                          </span>
                          <span className={`text-[12px] ${
                            isEarly  ? "text-emerald-600" :
                            isOnTime ? "text-sky-600" :
                                       "text-amber-600"
                          }`}>
                            {t.minutesDiff > 0 && `+${t.minutesDiff} min past checkout`}
                            {t.minutesDiff < 0 && `${Math.abs(t.minutesDiff)} min early`}
                            {t.minutesDiff === 0 && "Exactly on time"}
                          </span>
                        </div>
                      </div>
                      <p className="mt-1.5 px-0.5 text-[11px] text-slate-400">
                        Planned: <span className="font-semibold text-slate-600">{checkoutConfirm.nights} night{checkoutConfirm.nights !== 1 ? "s" : ""}</span>
                        {" · "}Grace: <span className="font-semibold text-slate-600">30 min</span>
                        {" · "}Late-checkout fees not yet applied.
                      </p>
                    </div>
                  );
                })()}

                {/* ── DEPARTURE DATE ───────────────────────────────
                    Staff-picked actual departure — fixes the late-pressed-
                    checkout mechanism (pressing days late no longer stamps
                    press-day). Bounded [latest room check-in, today]; the
                    checkout RPCs clamp identically (Dhaka-local) as backstop. */}
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">Departure Date</p>
                  <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[12.5px] text-slate-600">Guest actually left on</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">Defaults to today — back-date if the checkout is being recorded late.</p>
                    </div>
                    <input
                      type="date"
                      value={departISO}
                      min={departMinISO || undefined}
                      max={departMaxISO}
                      onChange={e => setCheckoutDepartISO(e.target.value)}
                      className="text-[13px] font-medium text-slate-800 bg-white border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-400"
                    />
                  </div>
                  {departISO !== departMaxISO && (
                    <p className="mt-1.5 px-0.5 text-[11px] font-medium text-amber-600">
                      ⚠ Back-dated departure — billing below is computed from {departISO}, not today.
                    </p>
                  )}
                </div>

                {/* ── BILLING SUMMARY ─────────────────────────────── */}
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">Billing Summary</p>
                  <div className="bg-slate-50 border border-slate-200 rounded-xl overflow-hidden">
                    <div className="divide-y divide-slate-100">
                      <div className="flex items-center justify-between px-4 py-2.5">
                        <span className="text-[13px] text-slate-600">Total Amount</span>
                        <span className="text-[13.5px] font-semibold text-slate-800">৳{checkoutConfirm.totalAmount.toLocaleString()}</span>
                      </div>
                      {extraChargeAmt > 0 && (
                        <div className="flex items-center justify-between px-4 py-2.5 bg-amber-50/50">
                          <span className="text-[13px] text-amber-700">Extra Charges</span>
                          <span className="text-[13.5px] font-semibold text-amber-700">+৳{extraChargeAmt.toLocaleString()}</span>
                        </div>
                      )}
                      {earlyDeductionAmt > 0 && (
                        <div className="flex items-center justify-between px-4 py-2.5 bg-emerald-50/50">
                          <span className="text-[13px] text-emerald-700">
                            Early Checkout
                            <span className="ml-1.5 text-[11.5px] font-normal text-emerald-600">
                              ({earlyDays} night{earlyDays !== 1 ? "s" : ""} deducted)
                            </span>
                          </span>
                          <span className="text-[13.5px] font-semibold text-emerald-700">−৳{earlyDeductionAmt.toLocaleString()}</span>
                        </div>
                      )}
                      {waivedAmt > 0 && (
                        <div className="flex items-center justify-between px-4 py-2.5 bg-amber-50/50">
                          <span className="text-[13px] text-amber-700">
                            Unused Night(s) Charged
                            <span className="ml-1.5 text-[11.5px] font-normal text-amber-600">(deduction waived)</span>
                          </span>
                          <span className="text-[13.5px] font-semibold text-amber-700">+৳{waivedAmt.toLocaleString()}</span>
                        </div>
                      )}
                      {moreDiscountAmtNum > 0 && (
                        <div className="flex items-center justify-between px-4 py-2.5 bg-violet-50/50">
                          <span className="text-[13px] text-violet-700">Additional Discount</span>
                          <span className="text-[13.5px] font-semibold text-violet-700">−৳{moreDiscountAmtNum.toLocaleString()}</span>
                        </div>
                      )}
                      <div className="flex items-center justify-between px-4 py-2.5">
                        <span className="text-[13px] text-slate-600">Amount Paid</span>
                        <span className={`text-[13.5px] font-semibold ${liveAmountPaid > 0 ? "text-emerald-700" : "text-slate-400"}`}>
                          {liveAmountPaid > 0 ? `৳${liveAmountPaid.toLocaleString()}` : "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between px-4 py-3 bg-slate-100/60">
                        <span className="text-[13px] font-bold text-slate-700">Final Payable</span>
                        <span className={`text-[16px] font-bold ${finalPayable > 0 ? "text-rose-600" : "text-emerald-600"}`}>
                          {finalPayable > 0 ? `৳${finalPayable.toLocaleString()}` : "৳0 — Settled ✓"}
                        </span>
                      </div>
                    </div>
                  </div>
                  {/* #58c — Pending refund hint: shown when discount causes paid_amount > effective_total */}
                  {finalPayableBeforeModalPay < 0 && (
                    <div className="flex items-center gap-2 mt-2 px-3 py-2 bg-sky-50 border border-sky-100 rounded-lg">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                        className="w-3.5 h-3.5 flex-shrink-0 text-sky-500">
                        <circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>
                      </svg>
                      <span className="text-[12px] text-sky-700 font-medium">
                        Pending refund of ৳{(-finalPayableBeforeModalPay).toLocaleString()} will be created
                      </span>
                    </div>
                  )}
                  {/* Payment status badge */}
                  <div className="flex items-center gap-1.5 mt-2 px-1">
                    <span className={`inline-flex items-center gap-1.5 text-[12px] font-semibold px-2.5 py-0.5 rounded-full ${paymentBadge(payStatus)}`}>
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${paymentDot(payStatus)}`}/>
                      {payStatus}
                    </span>
                    <span className="text-[11.5px] text-slate-400">payment status</span>
                  </div>
                </div>

                {/* ── CHARGE UNUSED NIGHT(S) — BK-1820 fix 3. Shown only when
                       the picked departure produces a deduction; a guest whose
                       extension night was agreed should still pay for it. ── */}
                {earlyDeductionAmt > 0 && (
                  <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3.5">
                    <label className="flex items-start gap-2.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={waiveDeduction}
                        onChange={e => {
                          setWaiveDeduction(e.target.checked);
                          setWaiveError("");
                          if (!e.target.checked) setWaiveReason("");
                        }}
                        className="mt-0.5 w-4 h-4 accent-amber-600 flex-shrink-0"
                      />
                      <span className="text-[12.5px] text-amber-800 leading-snug">
                        <span className="font-semibold">Charge the unused night{earlyDays !== 1 ? "s" : ""}</span>
                        {" "}— the guest still pays the ৳{earlyDeductionAmt.toLocaleString()} deduction
                        (e.g. an extension night the hotel agreed to charge).
                      </span>
                    </label>
                    {waiveDeduction && (
                      <div className="mt-2.5">
                        <input
                          type="text"
                          value={waiveReason}
                          onChange={e => { setWaiveReason(e.target.value); setWaiveError(""); }}
                          placeholder="Reason (required) — e.g. extension night agreed with guest"
                          className="w-full px-3 py-2 text-[13px] border border-amber-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-amber-400"
                        />
                        {waiveError && (
                          <p className="mt-1.5 text-[12px] font-medium text-rose-600">{waiveError}</p>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* ── EXTRA CHARGES — hidden behind a quiet outline button so
                       Add Payment stays the obvious action ──────────── */}
                {!showChargeSection ? (
                  <button
                    type="button"
                    onClick={() => setShowChargeSection(true)}
                    className="w-full flex items-center justify-center gap-2 min-h-11 px-4 py-2.5 text-[12.5px] font-semibold text-violet-700 bg-violet-50 border border-violet-200 rounded-xl hover:bg-violet-100 transition-colors"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 flex-shrink-0">
                      <circle cx="12" cy="12" r="10"/><path d="M12 8v8M8 12h8"/>
                    </svg>
                    Add Additional Charge
                    <span className="text-[11px] font-normal text-violet-600/80">damage, mini-bar, etc.</span>
                  </button>
                ) : (
                <div className="rounded-xl border border-violet-200 bg-violet-50/50 p-3.5">
                  <p className="text-[11px] font-bold text-violet-600 uppercase tracking-wider mb-2 flex items-center justify-between">
                    <span>
                      Additional Charges
                      <span className="ml-1.5 font-normal normal-case text-violet-500/80 text-[11px]">optional — damage, mini-bar, etc.</span>
                    </span>
                    <button
                      type="button"
                      onClick={collapseChargeSection}
                      className="inline-flex items-center min-h-11 px-2 -my-2 font-bold normal-case tracking-normal text-[12px] text-violet-700 hover:text-rose-600 underline transition-colors"
                    >
                      Remove
                    </button>
                  </p>
                  <div className="space-y-3">
                    {/* Charge type dropdown */}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">Charge Type</label>
                        <select
                          value={chargeType}
                          onChange={e => { setChargeType(e.target.value); setChargeError(""); }}
                          className="w-full px-3 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                            focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition appearance-none cursor-pointer"
                        >
                          <option value="">— Select type —</option>
                          {CHARGE_TYPES.map(t => (
                            <option key={t} value={t}>{t}</option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">Amount (BDT)</label>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none text-[13px]">৳</span>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            placeholder="0.00"
                            value={chargeAmount}
                            onChange={e => { setChargeAmount(e.target.value); setChargeError(""); }}
                            onWheel={e => (e.target as HTMLInputElement).blur()}
                            disabled={!chargeType}
                            className="w-full pl-6 pr-3 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                              placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition
                              disabled:bg-slate-50 disabled:cursor-not-allowed
                              [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                      </div>
                    </div>
                    {/* Description / note */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                        Description
                        {chargeType === "Other" && <span className="ml-1 text-rose-500">*</span>}
                        {chargeType && chargeType !== "Other" && <span className="ml-1 font-normal normal-case text-slate-400">(optional)</span>}
                      </label>
                      <input
                        type="text"
                        placeholder={
                          chargeType === "Mini-bar" ? "e.g. 3 soft drinks, 1 beer"
                          : chargeType === "Room damage" ? "e.g. Broken lamp"
                          : chargeType === "Other" ? "Required — describe the charge"
                          : "Optional note"
                        }
                        value={chargeNote}
                        onChange={e => { setChargeNote(e.target.value); setChargeError(""); }}
                        disabled={!chargeType}
                        className="w-full px-3.5 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                          placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition
                          disabled:bg-slate-50 disabled:cursor-not-allowed"
                      />
                    </div>
                    {chargeError && (
                      <p className="text-[11.5px] text-rose-600 flex items-center gap-1.5">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                          <circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>
                        </svg>
                        {chargeError}
                      </p>
                    )}
                    {/* Formatted preview */}
                    {chargeType && parseFloat(chargeAmount) > 0 && (
                      <div className="flex items-center gap-2 bg-violet-50 border border-violet-200 rounded-lg px-3.5 py-2.5">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-violet-600 flex-shrink-0">
                          <path d="M9 12l2 2 4-4M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
                        </svg>
                        <span className="text-[12px] text-violet-800 font-medium">
                          {formatChargeReason(chargeType, chargeNote) ?? chargeType} — ৳{parseFloat(chargeAmount).toLocaleString()}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
                )}

                {/* ── MORE DISCOUNT — deliberate detour behind a quiet button;
                       collapsing clears the fields so a hidden discount can
                       never be submitted ─────────────────────────────── */}
                {!showDiscountSection ? (
                  <button
                    type="button"
                    onClick={() => setShowDiscountSection(true)}
                    className="w-full flex items-center justify-center gap-2 min-h-11 px-4 py-2.5 text-[12.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-xl hover:bg-amber-100 transition-colors"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4 flex-shrink-0">
                      <path d="M20.59 13.41l-7.17 7.17a2 2 0 01-2.83 0L2 12V2h10l8.59 8.59a2 2 0 010 2.82z"/><path d="M7 7h.01"/>
                    </svg>
                    Apply Discount
                    <span className="text-[11px] font-normal text-amber-600/80">e.g. loyalty, manager approval</span>
                  </button>
                ) : (
                <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-3.5">
                  <p className="text-[11px] font-bold text-amber-600 uppercase tracking-wider mb-2 flex items-center justify-between">
                    <span>
                      More Discount
                      <span className="ml-1.5 font-normal normal-case text-amber-600/80 text-[11px]">optional — e.g. loyalty, manager approval</span>
                    </span>
                    <button
                      type="button"
                      onClick={collapseDiscountSection}
                      className="inline-flex items-center min-h-11 px-2 -my-2 font-bold normal-case tracking-normal text-[12px] text-amber-700 hover:text-rose-600 underline transition-colors"
                    >
                      Remove
                    </button>
                  </p>
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">Amount (BDT)</label>
                        <div className="relative">
                          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none text-[13px]">৳</span>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            placeholder="0.00"
                            value={moreDiscountAmt}
                            onChange={e => { setMoreDiscountAmt(e.target.value); setDiscountError(""); }}
                            onWheel={e => (e.target as HTMLInputElement).blur()}
                            className="w-full pl-6 pr-3 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                              placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                              [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          />
                        </div>
                      </div>
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                          Reason <span className="ml-1 font-normal normal-case text-slate-400">(optional)</span>
                        </label>
                        <input
                          type="text"
                          placeholder="e.g. Loyalty discount"
                          value={moreDiscountReason}
                          onChange={e => { setMoreDiscountReason(e.target.value); setDiscountError(""); }}
                          className="w-full px-3.5 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                            placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition"
                        />
                      </div>
                    </div>
                    {discountError && (
                      <p className="text-[11.5px] text-rose-600 flex items-center gap-1.5">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                          <circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>
                        </svg>
                        {discountError}
                      </p>
                    )}
                    {parseFloat(moreDiscountAmt) > 0 && (
                      <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-2.5">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0">
                          <path d="M9 12l2 2 4-4M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
                        </svg>
                        <span className="text-[12px] text-amber-800 font-medium">
                          Discount of ৳{parseFloat(moreDiscountAmt).toLocaleString()} will be applied
                          {moreDiscountReason.trim() && ` — ${moreDiscountReason.trim()}`}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
                )}

                {/* ── ADD PAYMENT — the common case; the most prominent of the
                       three sibling actions. Solid forest green #2E6F40 (hover
                       #255A34) is Arif's chosen colour — a DELIBERATE exception
                       to the "existing Tailwind palette only" rule. Do not
                       "correct" it back to an emerald token. ──────────── */}
                <div>
                  {!showModalPay ? (
                    <button
                      type="button"
                      onClick={() => { setShowModalPay(true); setModalPayAmt(""); setModalPayError(""); }}
                      className="w-full flex items-center justify-center gap-2 min-h-11 px-4 py-2.5 text-[13px] font-semibold text-white bg-[#2E6F40] rounded-xl hover:bg-[#255A34] transition-colors shadow-sm"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 flex-shrink-0">
                        <rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>
                      </svg>
                      Add Payment
                    </button>
                  ) : (
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-[11px] font-bold text-emerald-700 uppercase tracking-wider">Add Payment</p>
                    <button
                      type="button"
                      onClick={() => { setShowModalPay(false); setModalPayAmt(""); setModalPayError(""); }}
                      className="text-[12px] font-semibold px-3 py-1 rounded-lg border bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200 transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                  )}
                  {showModalPay && (
                    <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-4 space-y-3">
                      <p className="text-[12px] text-emerald-700 font-medium">
                        Enter the payment amount collected from the guest. It is recorded first, then checkout completes — if checkout is stopped, the payment stays on the booking and the balance updates.
                      </p>
                      <div>
                        <label
                          htmlFor="checkoutPayMethod"
                          className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide"
                        >
                          Payment Method
                        </label>
                        <select
                          id="checkoutPayMethod"
                          value={checkoutPayMethod}
                          onChange={e => setCheckoutPayMethod(e.target.value as PaymentMethod)}
                          className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-emerald-200 rounded-lg
                            focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-transparent transition"
                        >
                          {PAYMENT_METHODS.map(m => (
                            <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>
                          ))}
                        </select>
                      </div>
                      <div className="relative">
                        <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none">৳</span>
                        <input
                          type="number"
                          min={0.01}
                          step="0.01"
                          max={Math.max(0, finalPayableBeforeModalPay)}
                          placeholder="0.00"
                          value={modalPayAmt}
                          onChange={e => { setModalPayAmt(e.target.value); setModalPayError(""); }}
                          onWheel={e => (e.target as HTMLInputElement).blur()}
                          className="w-full pl-7 pr-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-emerald-200 rounded-lg
                            placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-transparent transition
                            [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                          autoFocus
                        />
                      </div>
                      {(isOverpayment || modalPayError) && (
                        <p className="text-[11.5px] text-rose-600">
                          {isOverpayment
                            ? `Cannot exceed outstanding balance of ৳${finalPayableBeforeModalPay.toLocaleString()}.`
                            : modalPayError}
                        </p>
                      )}
                      {!isOverpayment && finalPayableBeforeModalPay > 0 && (
                        <p className="text-[11.5px] text-emerald-700">
                          Max: <span className="font-bold">৳{finalPayableBeforeModalPay.toLocaleString()}</span> outstanding
                        </p>
                      )}
                    </div>
                  )}
                </div>

                {/* ── OUTSTANDING BALANCE WARNING + ADMIN OVERRIDE ── */}
                {finalPayable > 0 && (
                  <div>
                    <div className="bg-rose-50 border border-rose-200 rounded-lg px-4 py-3 mb-4 flex items-start gap-2">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5">
                        <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                        <path d="M12 9v4M12 17h.01"/>
                      </svg>
                      <div>
                        <p className="text-[12.5px] font-semibold text-rose-800 leading-snug">Outstanding balance blocks checkout.</p>
                        <p className="text-[12px] text-rose-600 mt-0.5">
                          Collect <span className="font-bold">৳{finalPayable.toLocaleString()}</span> before checkout, or use Admin Override to proceed with reason.
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 mb-3">
                      <span className="text-[12px] text-slate-500">Signed in as:</span>
                      <span className={`text-[12px] font-bold px-2.5 py-0.5 rounded-full capitalize ${
                        isAdmin ? "bg-amber-100 text-amber-800 border border-amber-300" : "bg-slate-100 text-slate-600 border border-slate-200"
                      }`}>
                        {role ?? "staff"}
                      </span>
                    </div>

                    <form onSubmit={e => { e.preventDefault(); handleAdminOverride(); }}>
                      <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                        Override Reason
                        <span className="ml-1 font-normal normal-case text-slate-400">(required for audit log)</span>
                      </label>
                      <textarea
                        rows={2}
                        placeholder={isAdmin
                          ? "e.g. Guest settling via bank transfer, confirmed by manager."
                          : "Only admins can enter a reason and override checkout."}
                        value={overrideReason}
                        onChange={e => { setOverrideReason(e.target.value); setOverrideError(""); }}
                        disabled={!isAdmin}
                        className={`w-full px-3.5 py-2.5 text-[13px] text-slate-800 bg-white border rounded-lg resize-none mb-3
                          placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent transition
                          ${!isAdmin ? "bg-slate-50 cursor-not-allowed text-slate-400" : "border-slate-200"}`}
                      />
                      {overrideError && <p className="mb-3 text-[11.5px] text-rose-600">{overrideError}</p>}
                      <div className="flex items-center justify-end gap-3">
                        <button type="button" onClick={closeCheckoutConfirm}
                          className="px-4 py-2.5 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors">
                          Cancel
                        </button>
                        <button type="submit" disabled={!isAdmin || isOverpayment}
                          className={`flex items-center gap-2 px-5 py-2.5 text-[13px] font-semibold rounded-lg transition-colors shadow-sm ${
                            isAdmin && !isOverpayment ? "text-white bg-amber-500 hover:bg-amber-600" : "text-slate-400 bg-slate-100 border border-slate-200 cursor-not-allowed"
                          }`}>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                            <rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0110 0v4"/>
                          </svg>
                          Admin Override Checkout
                        </button>
                      </div>
                    </form>
                  </div>
                )}

                {/* ── CONFIRM CHECKOUT ────────────────────────────── */}
                {finalPayable <= 0 && (
                  <div>
                    {overrideError && <p className="mb-3 text-[11.5px] text-rose-600">{overrideError}</p>}
                    {isOverpayment && (
                      <p className="mb-3 text-[11.5px] text-rose-600">
                        Payment amount exceeds outstanding balance of ৳{finalPayableBeforeModalPay.toLocaleString()}. Reduce the payment amount.
                      </p>
                    )}
                    <div className="flex items-center justify-end gap-3 pt-1">
                      <button type="button" onClick={closeCheckoutConfirm}
                        className="px-4 py-2.5 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors">
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => handleConfirmCheckout()}
                        disabled={isOverpayment}
                        className={`flex items-center gap-2 px-5 py-2.5 text-[13px] font-semibold rounded-lg transition-colors shadow-sm ${
                          isOverpayment
                            ? "text-slate-400 bg-slate-100 border border-slate-200 cursor-not-allowed"
                            : "text-white bg-slate-800 hover:bg-slate-900"
                        }`}
                      >
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                          <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
                        </svg>
                        Confirm Check-out
                      </button>
                    </div>
                  </div>
                )}

              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          PER-ROOM NORMAL CHECK-OUT MODAL
          Opened by the per-room "Check Out" button (on-time / late).
          No refund / early-deduction — a normal checkout deducts nothing.
      ══════════════════════════════════════════════════════ */}
      {checkoutRoomModal && (() => {
        const t = calcCheckoutTiming(checkoutRoomModal.scheduledCheckOut, checkoutRoomOpenedAt ?? new Date());
        const isOnTime = t.status === "on_time";
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={e => { if (e.target === e.currentTarget && !checkoutRoomBusy) setCheckoutRoomModal(null); }}
          >
            <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col">

              {/* ── Header ───────────────────────────────────────── */}
              <div className="flex items-center justify-between px-6 py-4 border-b bg-slate-50 border-slate-200 flex-shrink-0">
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 bg-emerald-600">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-white">
                      <path d="M19 12H5M12 5l7 7-7 7"/>
                    </svg>
                  </div>
                  <div>
                    <h2 className="text-[14px] font-bold leading-none text-slate-800">Confirm Check-out</h2>
                    <p className="text-[11.5px] mt-0.5 font-mono text-slate-400">{checkoutRoomModal.bookingId}</p>
                  </div>
                </div>
                <button
                  onClick={() => { if (!checkoutRoomBusy) setCheckoutRoomModal(null); }}
                  className="p-1.5 rounded-lg transition-colors text-slate-400 hover:text-slate-700 hover:bg-slate-100"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                    <path d="M18 6L6 18M6 6l12 12"/>
                  </svg>
                </button>
              </div>

              {/* ── Body ─────────────────────────────────────────── */}
              <div className="px-6 py-5 space-y-5">

                {/* Guest + room */}
                <div className="flex items-start gap-3">
                  <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold mt-0.5 ${avatarColor(checkoutRoomModal.guestName)}`}>
                    {initials(checkoutRoomModal.guestName)}
                  </div>
                  <div>
                    <p className="text-[13.5px] font-semibold text-slate-800">{checkoutRoomModal.guestName}</p>
                    <p className="text-[12px] text-slate-500">{checkoutRoomModal.roomLabel}</p>
                  </div>
                  <span className={`ml-auto flex-shrink-0 text-[11.5px] font-semibold px-2.5 py-0.5 rounded-full ${statusBadge(checkoutRoomModal.currentStatus as BookingStatus)}`}>
                    {checkoutRoomModal.currentStatus}
                  </span>
                </div>

                {/* ── Stay timing (mirrors booking-level modal) ────── */}
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">Stay Timing</p>
                  <div className="bg-slate-50 border border-slate-200 rounded-xl overflow-hidden">
                    <div className="divide-y divide-slate-100">
                      <div className="flex items-center justify-between px-4 py-2">
                        <span className="text-[12.5px] text-slate-500">Scheduled checkout</span>
                        <span className="text-[12.5px] font-medium text-slate-700">{checkoutRoomModal.scheduledCheckOut} · 11:59 AM</span>
                      </div>
                      <div className="flex items-center justify-between px-4 py-2">
                        <span className="text-[12.5px] text-slate-500">Grace period until</span>
                        <span className="text-[12.5px] text-slate-500">{fmtTime(t.graceDeadlineAt)}</span>
                      </div>
                      <div className="flex items-center justify-between px-4 py-2">
                        <span className="text-[12.5px] text-slate-500">Actual checkout</span>
                        <span className="text-[12.5px] font-semibold text-slate-800">{fmtShortDate(t.actualAt)} · {fmtTime(t.actualAt)}</span>
                      </div>
                    </div>
                    <div className={`flex items-center justify-between px-4 py-2.5 border-t ${isOnTime ? "bg-sky-50 border-sky-100" : "bg-amber-50 border-amber-100"}`}>
                      <span className={`text-[12.5px] font-semibold flex items-center gap-1.5 ${isOnTime ? "text-sky-700" : "text-amber-700"}`}>
                        {isOnTime ? <><span>✓</span> On time <span className="font-normal text-[11.5px]">(within grace)</span></> : <><span>⚠</span> Late checkout</>}
                      </span>
                      <span className={`text-[12px] ${isOnTime ? "text-sky-600" : "text-amber-600"}`}>
                        {t.minutesDiff > 0 && `+${t.minutesDiff} min past checkout`}
                        {t.minutesDiff === 0 && "Exactly on time"}
                      </span>
                    </div>
                  </div>
                  <p className="mt-1.5 px-0.5 text-[11px] text-slate-400">Normal checkout — no early-departure deduction applies.</p>
                </div>

                {/* ── Departure date — same rule as booking-level modal ── */}
                <div>
                  <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-2">Departure Date</p>
                  <div className="bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
                    <div>
                      <p className="text-[12.5px] text-slate-600">Guest actually left on</p>
                      <p className="text-[11px] text-slate-400 mt-0.5">Defaults to today — back-date if recording late.</p>
                    </div>
                    <input
                      type="date"
                      value={checkoutRoomDepartISO || localTodayISO()}
                      min={checkoutRoomModal.scheduledCheckIn || undefined}
                      max={localTodayISO()}
                      onChange={e => setCheckoutRoomDepartISO(e.target.value)}
                      disabled={checkoutRoomBusy}
                      className="text-[13px] font-medium text-slate-800 bg-white border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-slate-400 disabled:opacity-40"
                    />
                  </div>
                  {(checkoutRoomDepartISO || localTodayISO()) !== localTodayISO() && (
                    <p className="mt-1.5 px-0.5 text-[11px] font-medium text-amber-600">
                      ⚠ Back-dated departure — recorded as {checkoutRoomDepartISO}, not today.
                      {checkoutRoomDepartISO < checkoutRoomModal.scheduledCheckOut &&
                        " This is before the scheduled checkout — an early-departure deduction will apply."}
                    </p>
                  )}
                </div>

                {checkoutRoomError && (
                  <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{checkoutRoomError}</p>
                )}

                {/* ── Footer ─────────────────────────────────────── */}
                <div className="flex items-center justify-end gap-3 pt-1">
                  <button
                    type="button"
                    onClick={() => setCheckoutRoomModal(null)}
                    disabled={checkoutRoomBusy}
                    className="px-4 py-2.5 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    Keep Room
                  </button>
                  <button
                    type="button"
                    onClick={() => submitCheckoutRoom()}
                    disabled={checkoutRoomBusy}
                    className="flex items-center gap-2 px-5 py-2.5 text-[13px] font-semibold rounded-lg transition-colors shadow-sm text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                      <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
                    </svg>
                    {checkoutRoomBusy ? "Checking out…" : "Confirm Check-out"}
                  </button>
                </div>

              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          GUEST DOCUMENTS MODAL
          Opens from "Documents" button in every booking row.
          • Fetches documents for that booking on open.
          • Allows uploading new documents (image/PDF).
          • Admin can delete documents.
      ══════════════════════════════════════════════════════ */}
      {docsModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
          onClick={e => { if (e.target === e.currentTarget) closeDocsModal(); }}
        >
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xl overflow-hidden max-h-[90vh] flex flex-col">

            {/* Header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50 flex-shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-violet-600 flex items-center justify-center flex-shrink-0">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-white">
                    <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                    <path d="M14 2v6h6"/>
                  </svg>
                </div>
                <div>
                  <h2 className="text-[14px] font-semibold text-slate-800 leading-none">Guest Documents</h2>
                  <p className="text-[11.5px] text-slate-400 mt-0.5">
                    {docsModal.guestName} · <span className="font-mono">{docsModal.id}</span>
                  </p>
                </div>
              </div>
              <button onClick={closeDocsModal} className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200 rounded-lg transition-colors">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                  <path d="M18 6L6 18M6 6l12 12"/>
                </svg>
              </button>
            </div>

            {/* Scrollable body */}
            <div className="overflow-y-auto flex-1 px-6 py-5 space-y-6">

              {/* ── Document list ───────────────────────────────── */}
              <div>
                <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-3">
                  Uploaded Documents
                  {docsList.length > 0 && (
                    <span className="ml-2 text-violet-700 bg-violet-50 border border-violet-200 px-2 py-0.5 rounded-full font-bold text-[10.5px]">
                      {docsList.length}
                    </span>
                  )}
                </p>

                {/* Loader demoted (2026-08-25 loading redesign): sub-second
                    fetch in a modal whose header already renders — rows
                    simply appear when ready. */}
                {!docsLoading && docsError && (
                  <div className="bg-rose-50 border border-rose-200 rounded-lg px-4 py-3 space-y-2">
                    <div className="flex items-start gap-2">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5">
                        <circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>
                      </svg>
                      <p className="text-[12.5px] text-rose-700 leading-snug">{docsError}</p>
                    </div>
                    <button
                      onClick={() => docsModal && openDocsModal(docsModal)}
                      className="text-[11.5px] font-semibold text-rose-600 hover:text-rose-800 hover:underline ml-6"
                    >
                      Retry
                    </button>
                  </div>
                )}

                {!docsLoading && !docsError && docsList.length === 0 && (
                  <div className="flex flex-col items-center py-8 text-center">
                    <div className="w-10 h-10 rounded-full bg-slate-100 flex items-center justify-center mb-2">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" className="w-5 h-5 text-slate-300">
                        <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                        <path d="M14 2v6h6"/>
                      </svg>
                    </div>
                    <p className="text-[13px] text-slate-400">No documents uploaded yet.</p>
                    <p className="text-[12px] text-slate-300 mt-0.5">Use the form below to add the first document.</p>
                  </div>
                )}

                {!docsLoading && docsList.length > 0 && (
                  <div className="space-y-2">
                    {docsList.map(doc => {
                      const isImage = doc.fileType.startsWith("image/");
                      return (
                        <div key={doc.id} className="flex items-start gap-3 bg-slate-50 border border-slate-200 rounded-xl px-4 py-3 group">
                          {/* File type icon */}
                          <div className="w-8 h-8 rounded-lg bg-white border border-slate-200 flex items-center justify-center flex-shrink-0 mt-0.5">
                            {isImage ? (
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className="w-4 h-4 text-violet-500">
                                <rect x="3" y="3" width="18" height="18" rx="2"/>
                                <circle cx="8.5" cy="8.5" r="1.5"/>
                                <path d="M21 15l-5-5L5 21"/>
                              </svg>
                            ) : (
                              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" className="w-4 h-4 text-rose-500">
                                <path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/>
                                <path d="M14 2v6h6M9 13h6M9 17h6"/>
                              </svg>
                            )}
                          </div>
                          {/* Info */}
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-[11px] font-bold text-violet-700 bg-violet-50 border border-violet-200 px-2 py-0.5 rounded-full">
                                {doc.documentType}
                              </span>
                              <p className="text-[12.5px] font-medium text-slate-700 truncate max-w-[200px]">
                                {doc.fileName}
                              </p>
                            </div>
                            {doc.note && (
                              <p className="text-[11.5px] text-slate-500 mt-0.5 truncate">{doc.note}</p>
                            )}
                            <p className="text-[10.5px] text-slate-400 mt-0.5">
                              {new Date(doc.createdAt).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}
                            </p>
                          </div>
                          {/* Actions */}
                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            <a
                              href={doc.fileUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[11px] font-semibold text-violet-600 hover:text-violet-700 hover:underline"
                            >
                              View
                            </a>
                            {isAdmin && (
                              <button
                                onClick={() => handleDocDelete(doc.id, doc.storagePath)}
                                className="text-[11px] font-semibold text-rose-400 hover:text-rose-600 transition-colors px-1.5 py-0.5 rounded hover:bg-rose-50"
                                title="Delete document"
                              >
                                Delete
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* ── Upload new document ─────────────────────────── */}
              <div className="border-t border-slate-100 pt-5">
                <p className="text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-3">Add Document</p>

                <div className="space-y-3">
                  {/* Type + file on the same row */}
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                        Document Type <span className="text-rose-500">*</span>
                      </label>
                      <select
                        value={docType}
                        onChange={e => { setDocType(e.target.value); setDocUploadError(""); }}
                        className="w-full px-3 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                          focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition appearance-none cursor-pointer"
                      >
                        <option value="">— Select type —</option>
                        {DOCUMENT_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                        File <span className="text-rose-500">*</span>
                        <span className="ml-1 font-normal normal-case text-slate-400">({ALLOWED_EXTENSIONS_LABEL})</span>
                      </label>
                      <input
                        type="file"
                        accept={ALLOWED_MIME_TYPES.join(",")}
                        onChange={handleDocFileChange}
                        className="w-full text-[12px] text-slate-700 bg-white border border-slate-200 rounded-lg px-2.5 py-2
                          file:mr-2 file:py-1 file:px-2.5 file:rounded-md file:border-0 file:text-[11px] file:font-semibold
                          file:bg-violet-50 file:text-violet-700 hover:file:bg-violet-100 cursor-pointer"
                      />
                    </div>
                  </div>

                  {/* Optional note */}
                  <div>
                    <label className="block text-[11.5px] font-semibold text-slate-500 mb-1 uppercase tracking-wide">
                      Note <span className="font-normal normal-case text-slate-400">(optional)</span>
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Passport valid until 2028, visibly worn"
                      value={docNote}
                      onChange={e => setDocNote(e.target.value)}
                      className="w-full px-3.5 py-2.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg
                        placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition"
                    />
                  </div>

                  {/* Selected file preview */}
                  {docFile && (
                    <div className="flex items-center gap-2 bg-violet-50 border border-violet-200 rounded-lg px-3.5 py-2.5">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-violet-600 flex-shrink-0">
                        <path d="M9 12l2 2 4-4M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/>
                      </svg>
                      <span className="text-[12px] text-violet-800 font-medium truncate">{docFile.name}</span>
                      <span className="text-[11px] text-violet-500 ml-auto flex-shrink-0">
                        {(docFile.size / 1024).toFixed(0)} KB
                      </span>
                    </div>
                  )}

                  {/* Error */}
                  {docUploadError && (
                    <p className="text-[11.5px] text-rose-600 flex items-center gap-1.5">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                        <circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>
                      </svg>
                      {docUploadError}
                    </p>
                  )}

                  {/* Submit */}
                  <div className="flex items-center justify-end gap-3 pt-1">
                    <button type="button" onClick={closeDocsModal}
                      className="px-4 py-2 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors">
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={handleDocUpload}
                      disabled={docUploading || !docType || !docFile}
                      className={`flex items-center gap-2 px-5 py-2 text-[13px] font-semibold rounded-lg transition-colors shadow-sm ${
                        docUploading || !docType || !docFile
                          ? "text-slate-400 bg-slate-100 border border-slate-200 cursor-not-allowed"
                          : "text-white bg-violet-600 hover:bg-violet-700"
                      }`}
                    >
                      {docUploading ? (
                        <>
                          <svg className="w-4 h-4 animate-spin" viewBox="0 0 24 24" fill="none">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"/>
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"/>
                          </svg>
                          Uploading…
                        </>
                      ) : (
                        <>
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                            <path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12"/>
                          </svg>
                          Upload Document
                        </>
                      )}
                    </button>
                  </div>
                </div>
              </div>

            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          ADD PAYMENT MODAL
          Opens when admin clicks "Add Payment" on a booking row.
          Validates: amount > 0, amount ≤ outstanding balance.
          On confirm: calls recordPayment() in HotelContext which
          updates amountPaid and re-derives PaymentStatus.
          TODO: When billing module is added, also create a
                payment_transactions record here.
      ══════════════════════════════════════════════════════ */}
      {payModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm"
          onClick={e => { if (e.target === e.currentTarget) closePayModal(); }}
        >
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden">

            {/* Modal header */}
            <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200 bg-slate-50">
              <div className="flex items-center gap-2.5">
                <div className="w-7 h-7 rounded-lg bg-emerald-600 flex items-center justify-center">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-white">
                    <path d="M12 5v14M5 12h14"/>
                  </svg>
                </div>
                <div>
                  <h2 className="text-[14px] font-semibold text-slate-800 leading-none">
                    Record Payment
                  </h2>
                  <p className="text-[11.5px] text-slate-400 mt-0.5 font-mono">
                    {payModal.id}
                  </p>
                </div>
              </div>
              <button
                onClick={closePayModal}
                className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-200 rounded-lg transition-colors"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                  <path d="M18 6L6 18M6 6l12 12"/>
                </svg>
              </button>
            </div>

            {/* Payment summary */}
            <div className="px-6 pt-5 pb-4">
              {/* Guest info */}
              <div className="flex items-center gap-3 mb-5">
                <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 text-[11px] font-bold ${avatarColor(payModal.guestName)}`}>
                  {initials(payModal.guestName)}
                </div>
                <div>
                  <p className="text-[13.5px] font-semibold text-slate-800">{payModal.guestName}</p>
                  <p className="text-[12px] text-slate-400">
                    {primaryRoomLabel(payModal.rooms ?? [])}{representingRooms(payModal.rooms ?? []).length === 1 ? ` · ${catDisplay(payModal.roomCategory)}` : ""} · {payModal.nights} night{payModal.nights !== 1 ? "s" : ""}
                  </p>
                </div>
              </div>

              {/* Not-checked-in warning / block */}
              {payModal.status !== "Checked In" && (
                isAdmin ? (
                  /* Admin: show warning but allow proceeding */
                  <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-3.5 py-3 mb-4">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5">
                      <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/>
                      <path d="M12 9v4M12 17h.01"/>
                    </svg>
                    <p className="text-[12px] text-amber-800">
                      <span className="font-semibold">This booking is not checked in yet.</span>{" "}
                      Recording a payment now is allowed for admins — confirm the guest is present before proceeding.
                    </p>
                  </div>
                ) : (
                  /* Staff: block entirely — this path shouldn't normally be reachable */
                  <div className="flex items-start gap-2 bg-rose-50 border border-rose-200 rounded-lg px-3.5 py-3 mb-4">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-rose-500 flex-shrink-0 mt-0.5">
                      <circle cx="12" cy="12" r="10"/><path d="M4.93 4.93l14.14 14.14"/>
                    </svg>
                    <p className="text-[12px] text-rose-700">
                      <span className="font-semibold">Payment unavailable.</span>{" "}
                      This booking is not checked in yet. Please complete check-in first.
                    </p>
                  </div>
                )
              )}

              {/* Amount breakdown */}
              <div className="grid grid-cols-3 gap-3 mb-5">
                <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2.5 text-center">
                  <p className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider mb-1">Total</p>
                  <p className="text-[15px] font-bold text-slate-800">৳{payModal.totalAmount.toLocaleString()}</p>
                </div>
                <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2.5 text-center">
                  <p className="text-[10px] font-semibold text-emerald-600 uppercase tracking-wider mb-1">Paid</p>
                  <p className="text-[15px] font-bold text-emerald-700">৳{payModal.amountPaid.toLocaleString()}</p>
                </div>
                <div className="bg-rose-50 border border-rose-200 rounded-lg px-3 py-2.5 text-center">
                  <p className="text-[10px] font-semibold text-rose-500 uppercase tracking-wider mb-1">Due</p>
                  <p className="text-[15px] font-bold text-rose-600">
                    ৳{calcTrueDue(payModal).toLocaleString()}
                  </p>
                </div>
              </div>

              {/* Payment form — hidden for staff when not checked in */}
              {!isAdmin && payModal.status !== "Checked In" ? null : <form onSubmit={handlePaySubmit} noValidate>
                <div className="mb-4">
                  <label
                    htmlFor="payMethod"
                    className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide"
                  >
                    Payment Method
                  </label>
                  <select
                    id="payMethod"
                    value={payMethod}
                    onChange={e => setPayMethod(e.target.value as PaymentMethod)}
                    className="w-full px-3.5 py-2.5 text-[14px] font-semibold text-slate-800 bg-white border border-slate-200 rounded-lg
                      focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-transparent transition"
                  >
                    {PAYMENT_METHODS.map(m => (
                      <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>
                    ))}
                  </select>
                </div>
                <div className="mb-4">
                  <label className="block text-[12px] font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Payment Amount (BDT) <span className="text-rose-500">*</span>
                  </label>
                  <div className="relative">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none">
                      ৳
                    </span>
                    <input
                      type="number"
                      min={0.01}
                      step="0.01"
                      max={calcTrueDue(payModal)}
                      placeholder="0.00"
                      value={payAmount}
                      onChange={e => {
                        setPayAmount(e.target.value);
                        if (payError) setPayError("");
                      }}
                      onWheel={e => (e.target as HTMLInputElement).blur()}
                      autoFocus
                      className={`w-full pl-7 pr-3.5 py-2.5 text-[14px] font-semibold text-slate-800 bg-white border rounded-lg
                        placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-emerald-400 focus:border-transparent transition
                        [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none
                        ${payError ? "border-rose-300 bg-rose-50" : "border-slate-200"}`}
                    />
                  </div>
                  {/* Validation error */}
                  {payError && (
                    <div className="mt-2 flex items-start gap-1.5">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-rose-500 flex-shrink-0 mt-0.5">
                        <circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>
                      </svg>
                      <p className="text-[11.5px] text-rose-600">{payError}</p>
                    </div>
                  )}
                  {/* Quick-fill "pay full balance" helper */}
                  {calcTrueDue(payModal) > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setPayAmount(String(calcTrueDue(payModal)));
                        setPayError("");
                      }}
                      className="mt-2 text-[11.5px] font-medium text-emerald-600 hover:text-emerald-700 hover:underline transition-colors"
                    >
                      Pay full balance (৳{calcTrueDue(payModal).toLocaleString()})
                    </button>
                  )}
                </div>

                {/* Live preview of new status */}
                {payAmount && parseFloat(payAmount) > 0 && parseFloat(payAmount) <= calcTrueDue(payModal) && (
                  <div className="mb-4 flex items-center gap-3 bg-slate-50 border border-slate-200 rounded-lg px-4 py-2.5">
                    <p className="text-[12px] text-slate-500 flex-1">After this payment:</p>
                    <p className="text-[12px] font-semibold text-emerald-700">
                      ৳{(payModal.amountPaid + parseFloat(payAmount)).toLocaleString()} paid
                    </p>
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                      paymentBadge(derivePaymentStatus(payModal.totalAmount, payModal.amountPaid + parseFloat(payAmount), payModal.status, payModal.extraChargeAmount, payModal.additionalDiscountAmount))
                    }`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${
                        paymentDot(derivePaymentStatus(payModal.totalAmount, payModal.amountPaid + parseFloat(payAmount), payModal.status, payModal.extraChargeAmount, payModal.additionalDiscountAmount))
                      }`} />
                      {derivePaymentStatus(payModal.totalAmount, payModal.amountPaid + parseFloat(payAmount), payModal.status, payModal.extraChargeAmount, payModal.additionalDiscountAmount)}
                    </span>
                  </div>
                )}

                {/* Modal actions */}
                <div className="flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={closePayModal}
                    className="px-4 py-2.5 text-[13px] font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="flex items-center gap-2 px-5 py-2.5 text-[13px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors shadow-sm"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                      <path d="M22 11.08V12a10 10 0 11-5.93-9.14"/><path d="M22 4L12 14.01l-3-3"/>
                    </svg>
                    Record Payment
                  </button>
                </div>
              </form>}
            </div>
          </div>
        </div>
      )}

      {/* ── TIMELINE MODAL ─────────────────────────────────────── */}
      {timelineModal && (() => {
        const b = timelineModal;
        const due = calcTrueDue(b);
        const isCancelled     = b.status === "Cancelled";
        const showReservation = b.status === "Confirmed" || b.status === "Checked In";
        const showInvoice     = b.status === "Checked In" || b.status === "Checked Out";
        const showEdit        = b.status === "Confirmed" || b.status === "Checked In";

        // Node helper: filled circle when timestamp present, hollow when pending
        function Node({ color, pending }: { color: string; pending?: boolean }) {
          if (pending) {
            return (
              <div className={`w-3 h-3 rounded-full border-2 ${color} bg-white flex-shrink-0`} />
            );
          }
          return <div className={`w-3 h-3 rounded-full ${color} flex-shrink-0`} />;
        }

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ backgroundColor: "rgba(0,0,0,0.45)" }}
            onClick={() => setTimelineModal(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
                <div className="flex items-center gap-2">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-amber-500">
                    <circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>
                  </svg>
                  <h2 className="text-[14px] font-semibold text-slate-800">Booking Timeline</h2>
                </div>
                <button
                  onClick={() => setTimelineModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4">
                    <path d="M18 6L6 18M6 6l12 12"/>
                  </svg>
                </button>
              </div>

              <div className="px-6 py-5 space-y-6">

                {/* ── Guest summary ────────────────────────────── */}
                <div className="flex items-center gap-3">
                  <div className={`w-10 h-10 rounded-full flex items-center justify-center text-white text-[13px] font-bold flex-shrink-0 ${avatarColor(b.guestName)}`}>
                    {initials(b.guestName)}
                  </div>
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold text-slate-800 truncate">{b.guestName}</p>
                    {b.rooms.map(r => (
                      <p key={r.id} className="text-[11.5px] text-slate-500">
                        Room {r.roomNumber} · {r.checkIn} → {r.checkOut}
                      </p>
                    ))}
                    {displayEmail(b.email) && (
                      <p className="text-[11px] text-slate-400 truncate">{displayEmail(b.email)}</p>
                    )}
                  </div>
                  <div className="ml-auto flex-shrink-0">
                    <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold ${statusBadge(b.status)}`}>
                      {b.status}
                    </span>
                  </div>
                </div>

                {/* ── Booking ID chip ───────────────────────────── */}
                <div className="flex items-center gap-2 bg-slate-50 rounded-lg px-3 py-2">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-slate-400 flex-shrink-0">
                    <rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>
                  </svg>
                  <p className="text-[12px] text-slate-500">Booking ID</p>
                  <p className="text-[12px] font-semibold text-slate-700 ml-auto">{b.id}</p>
                </div>

                {/* ── Timeline nodes ────────────────────────────── */}
                <div>
                  <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-3">Lifecycle</p>
                  <div className="space-y-0">

                    {/* Node 1 — Booking Created */}
                    <div className="flex gap-3">
                      <div className="flex flex-col items-center">
                        <Node color="bg-indigo-500" />
                        <div className="w-px flex-1 bg-slate-200 mt-1" />
                      </div>
                      <div className="pb-5 min-w-0">
                        <p className="text-[12px] font-semibold text-slate-700">Booking Created</p>
                        {b.createdAt ? (
                          <p className="text-[11.5px] text-slate-500 mt-0.5">{formatTimestamp(b.createdAt)}</p>
                        ) : (
                          <p className="text-[11.5px] text-slate-400 italic mt-0.5">Timestamp not recorded</p>
                        )}
                      </div>
                    </div>

                    {isCancelled ? (
                      /* Cancelled terminal node */
                      <div className="flex gap-3">
                        <div className="flex flex-col items-center">
                          <Node color="bg-rose-500" />
                        </div>
                        <div className="pb-1 min-w-0">
                          <p className="text-[12px] font-semibold text-rose-600">Booking Cancelled</p>
                          <p className="text-[11.5px] text-slate-400 italic mt-0.5">No further activity</p>
                        </div>
                      </div>
                    ) : (
                      <>
                        {/* Node 2 — Checked In */}
                        <div className="flex gap-3">
                          <div className="flex flex-col items-center">
                            <Node
                              color={b.checkedInAt ? "bg-emerald-500" : "border-slate-300"}
                              pending={!b.checkedInAt}
                            />
                            <div className="w-px flex-1 bg-slate-200 mt-1" />
                          </div>
                          <div className="pb-5 min-w-0">
                            <p className={`text-[12px] font-semibold ${b.checkedInAt ? "text-slate-700" : "text-slate-400"}`}>
                              Checked In
                            </p>
                            {b.checkedInAt ? (
                              <p className="text-[11.5px] text-slate-500 mt-0.5">{formatTimestamp(b.checkedInAt)}</p>
                            ) : (
                              <p className="text-[11.5px] text-slate-400 italic mt-0.5">Pending</p>
                            )}
                          </div>
                        </div>

                        {/* Node 3 — Checked Out */}
                        <div className="flex gap-3">
                          <div className="flex flex-col items-center">
                            <Node
                              color={b.checkedOutAt ? (b.checkoutOverride?.used ? "bg-amber-500" : "bg-slate-500") : "border-slate-300"}
                              pending={!b.checkedOutAt}
                            />
                          </div>
                          <div className="pb-1 min-w-0">
                            <p className={`text-[12px] font-semibold ${b.checkedOutAt ? (b.checkoutOverride?.used ? "text-amber-700" : "text-slate-700") : "text-slate-400"}`}>
                              Checked Out
                              {b.checkoutOverride?.used && (
                                <span className="ml-1.5 text-[10px] font-semibold bg-amber-100 text-amber-700 px-1.5 py-0.5 rounded-full">Override</span>
                              )}
                            </p>
                            {b.checkedOutAt ? (
                              <p className="text-[11.5px] text-slate-500 mt-0.5">{formatTimestamp(b.checkedOutAt)}</p>
                            ) : (
                              <p className="text-[11.5px] text-slate-400 italic mt-0.5">Pending</p>
                            )}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {/* ── Override details ──────────────────────────── */}
                {b.checkoutOverride?.used && (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 space-y-2">
                    <div className="flex items-center gap-1.5">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 text-amber-600 flex-shrink-0">
                        <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>
                      </svg>
                      <p className="text-[11.5px] font-semibold text-amber-700">Admin Override Used</p>
                    </div>
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-[11.5px]">
                      <span className="text-amber-600/70">Authorized by</span>
                      <span className="font-medium text-amber-800">{b.checkoutOverride.by}</span>
                      {b.checkoutOverride.overrideUsedAt && (
                        <>
                          <span className="text-amber-600/70">At</span>
                          <span className="font-medium text-amber-800">{formatTimestamp(b.checkoutOverride.overrideUsedAt)}</span>
                        </>
                      )}
                      <span className="text-amber-600/70">Reason</span>
                      <span className="font-medium text-amber-800 break-words">{b.checkoutOverride.reason}</span>
                    </div>
                    {due === 0 && (
                      <p className="text-[11px] text-amber-600/70 italic">Balance subsequently settled.</p>
                    )}
                  </div>
                )}

                {/* ── Payment summary ───────────────────────────── */}
                <div>
                  <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-3">Payment Summary</p>
                  <div className="grid grid-cols-3 gap-2 mb-3">
                    <div className="bg-slate-50 rounded-lg px-3 py-2.5 text-center">
                      <p className="text-[10.5px] text-slate-400 mb-1">Total</p>
                      <p className="text-[13px] font-bold text-slate-700">৳{b.totalAmount.toLocaleString()}</p>
                    </div>
                    <div className="bg-emerald-50 rounded-lg px-3 py-2.5 text-center">
                      <p className="text-[10.5px] text-emerald-500 mb-1">Paid</p>
                      <p className="text-[13px] font-bold text-emerald-700">৳{b.amountPaid.toLocaleString()}</p>
                    </div>
                    <div className={`rounded-lg px-3 py-2.5 text-center ${due > 0 ? "bg-rose-50" : "bg-slate-50"}`}>
                      <p className={`text-[10.5px] mb-1 ${due > 0 ? "text-rose-400" : "text-slate-400"}`}>Due</p>
                      <p className={`text-[13px] font-bold ${due > 0 ? "text-rose-600" : "text-slate-400"}`}>
                        ৳{due.toLocaleString()}
                      </p>
                    </div>
                  </div>
                  {b.lastPaymentMethod && (
                    <p className="text-[11.5px] text-slate-500 mt-1 mb-2">
                      Last payment via{" "}
                      <span className="font-medium text-slate-700">
                        {formatPaymentMethod(b.lastPaymentMethod)}
                      </span>
                    </p>
                  )}
                  <div className="flex items-center justify-between px-3 py-2 bg-slate-50 rounded-lg">
                    <p className="text-[11.5px] text-slate-500">Payment status</p>
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold ${paymentBadge(b.payment)}`}>
                      <span className={`w-1.5 h-1.5 rounded-full ${paymentDot(b.payment)}`} />
                      {b.payment}
                    </span>
                  </div>
                </div>

                {/* ── Payment History ─────────────────────────── */}
                {/* Loader demoted (2026-08-25): headers render immediately,
                    rows appear when the sub-second fetch lands. */}
                {!tlLoading && tlPayments && tlPayments.length > 0 && (() => {
                  const totalIn  = tlPayments.filter(p => p.amount > 0).reduce((s, p) => s + p.amount, 0);
                  const totalOut = tlPayments.filter(p => p.amount < 0).reduce((s, p) => s + Math.abs(p.amount), 0);
                  const netPaid  = totalIn - totalOut;
                  return (
                    <div className="mt-5">
                      <div className="flex items-center gap-2 mb-3">
                        <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Payment History</p>
                        <span className="text-[10px] font-semibold bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded-full">{tlPayments.length}</span>
                      </div>
                      <div className="space-y-1.5 mb-3">
                        {tlPayments.map(p => (
                          <div key={p.id} className="flex items-center gap-2 text-[11.5px]">
                            <span className="text-slate-400 w-14 shrink-0 text-[10.5px]">
                              {new Date(p.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                            </span>
                            <span className={`font-semibold w-20 shrink-0 ${p.amount < 0 ? "text-rose-600" : "text-emerald-700"}`}>
                              {p.amount < 0 ? "−" : "+"}৳{Math.abs(p.amount).toLocaleString()}
                            </span>
                            <span className="text-slate-500 shrink-0">{formatPaymentMethod(p.method)}</span>
                            {p.notes && (
                              <span className="text-slate-400 truncate text-[10.5px] italic">{p.notes}</span>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="pt-2 border-t border-slate-100 space-y-0.5">
                        <div className="flex justify-between text-[11px]">
                          <span className="text-slate-400">Total Received</span>
                          <span className="font-medium text-slate-700">৳{totalIn.toLocaleString()}</span>
                        </div>
                        {totalOut > 0 && (
                          <div className="flex justify-between text-[11px]">
                            <span className="text-slate-400">Total Refunded</span>
                            <span className="font-medium text-rose-600">৳{totalOut.toLocaleString()}</span>
                          </div>
                        )}
                        <div className="flex justify-between text-[11px] font-semibold">
                          <span className="text-slate-600">Net Paid</span>
                          <span className="text-slate-800">৳{netPaid.toLocaleString()}</span>
                        </div>
                      </div>
                    </div>
                  );
                })()}
                {!tlLoading && tlPayments && tlPayments.length === 0 && (
                  <p className="text-[11px] text-slate-400 italic mt-4">No payment history recorded.</p>
                )}

                {/* ── Refunds ─────────────────────────────────── */}
                {!tlLoading && tlRefunds && tlRefunds.length > 0 && (
                  <div className="mt-5">
                    <div className="flex items-center gap-2 mb-3">
                      <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide">Refunds</p>
                      <span className="text-[10px] font-semibold bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded-full">{tlRefunds.length}</span>
                    </div>
                    <div className="space-y-3">
                      {tlRefunds.map(refund => (
                        <div key={refund.id} className="border border-slate-100 rounded-xl px-3 py-3 space-y-2">
                          {/* Header row */}
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[12.5px] font-semibold text-slate-800">
                                ৳{refund.amount.toLocaleString()}
                              </span>
                              <span className={`text-[10px] font-semibold px-1.5 py-0.5 rounded-full border ${
                                refund.status === "pending"   ? "bg-amber-50 text-amber-700 border-amber-200" :
                                refund.status === "disbursed" ? "bg-emerald-50 text-emerald-700 border-emerald-200" :
                                "bg-slate-100 text-slate-500 border-slate-200"
                              }`}>
                                {refund.status === "pending" ? "Pending" : refund.status === "disbursed" ? "Disbursed" : "Denied"}
                              </span>
                            </div>
                            <span className="text-[10.5px] text-slate-400">
                              {new Date(refund.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                            </span>
                          </div>
                          {/* Reason */}
                          {refund.reason && (
                            <p className="text-[11px] text-slate-500 italic">&ldquo;{refund.reason}&rdquo;</p>
                          )}
                          {/* Disbursement audit detail */}
                          {refund.status === "disbursed" && refund.disbursedAt && (
                            <p className="text-[10.5px] text-slate-400">
                              {formatPaymentMethod(refund.disbursementMethod)}
                              {" · "}
                              {new Date(refund.disbursedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                              {refund.notes ? ` · "${refund.notes}"` : ""}
                            </p>
                          )}
                          {/* Denial note */}
                          {refund.status === "denied" && refund.notes && (
                            <p className="text-[10.5px] text-slate-400 italic">{refund.notes}</p>
                          )}
                          {/* Action buttons — pending only, ADMIN only (2026-08-20):
                              refund decisions are admin actions, matching the
                              admin-only refunds UPDATE policy. deny_refund is
                              SECURITY INVOKER (staff calls became silent no-ops
                              under the policy — now also raises on zero rows);
                              disburse_refund is SECURITY DEFINER and would still
                              work for staff, so the gate here is the boundary. */}
                          {isAdmin && refund.status === "pending" && (
                            <div className="flex items-center gap-1.5 pt-0.5">
                              <button
                                type="button"
                                onClick={() => setDisburseModal({
                                  refundId:   refund.id,
                                  bookingRef: b.id,
                                  amount:     refund.amount,
                                  method:     "",
                                  notes:      "",
                                  submitting: false,
                                  error:      null,
                                })}
                                className="text-[10.5px] font-semibold text-emerald-700 hover:text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 px-2 py-0.5 rounded transition-colors"
                              >Mark Disbursed</button>
                              <button
                                type="button"
                                onClick={() => setDenyModal({
                                  refundId:   refund.id,
                                  bookingRef: b.id,
                                  amount:     refund.amount,
                                  reason:     "",
                                  submitting: false,
                                  error:      null,
                                })}
                                className="text-[10.5px] font-semibold text-rose-600 hover:text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-200 px-2 py-0.5 rounded transition-colors"
                              >Deny</button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

              </div>


              {/* Footer */}
              <div className="px-6 pb-5">
                <div className="flex flex-wrap gap-2">

                  {/* Reservation Details — Confirmed or Checked In */}
                  {showReservation && (
                    <button
                      onClick={() => window.open(`/bookings/${b.id}/reservation`, "_blank")}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-[12.5px] font-semibold
                        text-slate-700 bg-white border border-slate-300 rounded-xl
                        hover:border-amber-400 hover:text-amber-700 hover:bg-amber-50
                        transition-colors"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                        strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                        <polyline points="14 2 14 8 20 8"/>
                      </svg>
                      Reservation
                    </button>
                  )}

                  {/* Invoice — Checked In or Checked Out */}
                  {showInvoice && (
                    <button
                      onClick={() => window.open(`/bookings/${b.id}/invoice`, "_blank")}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-[12.5px] font-semibold
                        text-slate-700 bg-white border border-slate-300 rounded-xl
                        hover:border-amber-400 hover:text-amber-700 hover:bg-amber-50
                        transition-colors"
                    >
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
                        strokeLinecap="round" strokeLinejoin="round" className="w-3.5 h-3.5">
                        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                        <polyline points="14 2 14 8 20 8"/>
                        <line x1="16" y1="13" x2="8" y2="13"/>
                        <line x1="16" y1="17" x2="8" y2="17"/>
                        <polyline points="10 9 9 9 8 9"/>
                      </svg>
                      Invoice
                    </button>
                  )}

                  {/* Edit Booking — Confirmed or Checked In */}
                  {showEdit && (
                    <button
                      onClick={() => { setTimelineModal(null); setEditTarget(b); }}
                      className="inline-flex items-center gap-1.5 px-3 py-2 text-[12.5px] font-semibold
                        text-white bg-violet-600 hover:bg-violet-700 rounded-xl transition-colors"
                    >
                      Edit Booking
                    </button>
                  )}

                  {/* Close — always visible */}
                  <button
                    onClick={() => setTimelineModal(null)}
                    className="px-3 py-2 text-[12.5px] font-medium text-slate-600
                      bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors"
                  >
                    Close
                  </button>

                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          RISKY-EDIT CONFIRMATION MODAL
          z-[60] is INTENTIONAL — this dialog must sit above the
          Edit Booking modal (z-50) so the confirmation is visible
          when triggered by a risky save attempt.

          Modal z-index hierarchy:
            z-40  : Toasts, dropdowns
            z-50  : Primary modals (Edit Booking, Timeline, etc.)
            z-[60]: Confirmation dialogs over primary modals
            z-[70]: Critical alerts (reserved for future use)
          ══════════════════════════════════════════════════════ */}
      {confirmDiffs !== null && editTarget && (
        <div
          className="fixed inset-0 z-[60] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center px-4"
          onClick={handleConfirmCancel}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl w-full max-w-sm"
            onClick={e => e.stopPropagation()}
          >
            {/* Header */}
            <div className="px-6 pt-5 pb-4 border-b border-rose-100 bg-rose-50 rounded-t-2xl">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-full bg-rose-100 flex items-center justify-center shrink-0">
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-rose-500" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                </div>
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-800">Confirm changes</h3>
                  <p className="text-[11.5px] text-slate-500 mt-0.5">Review before saving {editTarget.id}</p>
                </div>
              </div>
            </div>

            {/* Diff table */}
            <div className="px-6 py-4">
              <table className="w-full text-[12px]">
                <thead>
                  <tr className="border-b border-slate-100">
                    <th className="text-left pb-2 text-[11px] font-semibold text-slate-400 uppercase tracking-wide w-1/3">Field</th>
                    <th className="text-left pb-2 text-[11px] font-semibold text-slate-400 uppercase tracking-wide w-1/3">From</th>
                    <th className="text-left pb-2 text-[11px] font-semibold text-slate-400 uppercase tracking-wide w-1/3">To</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {confirmDiffs.map(row => (
                    <tr key={row.field}>
                      <td className="py-2 font-medium text-slate-600">{row.field}</td>
                      <td className="py-2 text-slate-400 line-through">{row.from}</td>
                      <td className="py-2 font-semibold text-slate-800">{row.to}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-3 px-6 pb-5 pt-2">
              <button
                type="button"
                onClick={handleConfirmCancel}
                className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors"
              >
                Go back
              </button>
              <button
                type="button"
                onClick={handleConfirmSubmit}
                className="px-5 py-2 text-[13px] font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors"
              >
                Confirm &amp; Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ══════════════════════════════════════════════════════
          EDIT BOOKING MODAL (fixed overlay)
          ══════════════════════════════════════════════════════ */}
      {editTarget && (() => {
        return (
          <div
            className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-start justify-center overflow-y-auto py-8 px-4"
            onClick={handleEditCancel}
          >
            <div
              className="bg-white rounded-2xl shadow-2xl w-full max-w-3xl my-auto"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
                <div>
                  <h2 className="text-[15px] font-semibold text-slate-800">Edit Booking</h2>
                  <p className="text-[12px] text-slate-400 mt-0.5 flex items-center gap-1.5">
                    {editTarget.id}
                    <span className={`inline-flex items-center px-1.5 py-0.5 rounded-full text-[10.5px] font-semibold ${statusBadge(editTarget.status)}`}>
                      {editTarget.status}
                    </span>
                  </p>
                </div>
                <button
                  onClick={handleEditCancel}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
                >
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>

              {/* Locked-rooms info banner */}
              {editForm.rooms.some(r => r.locked) && (
                <div className="mx-6 mt-4 px-4 py-2.5 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2">
                  <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                  </svg>
                  <p className="text-[12px] text-amber-700 leading-snug">
                    <span className="font-semibold">
                      {editForm.rooms.filter(r => r.locked).length} room{editForm.rooms.filter(r => r.locked).length !== 1 ? "s" : ""} locked
                    </span>{" "}due to status — only Confirmed rooms can be edited.
                  </p>
                </div>
              )}

              <div className="px-6 py-4 space-y-5">

                {/* ── Guest Info ─────────────────────────────── */}
                <div>
                  <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-3">Guest Info</p>
                  <div className="space-y-3">
                    <div>
                      <label className="block text-[12px] font-medium text-slate-600 mb-1">Guest Name *</label>
                      <input
                        type="text"
                        value={editForm.guestName}
                        onChange={e => { setEditForm(p => ({ ...p, guestName: e.target.value })); setEditErrors(p => ({ ...p, guestName: undefined })); }}
                        className={`w-full px-3 py-2 text-[13px] rounded-xl border ${editErrors.guestName ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400`}
                        placeholder="Full name"
                      />
                      {editErrors.guestName && <p className="mt-1 text-[11.5px] text-red-500">{editErrors.guestName}</p>}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[12px] font-medium text-slate-600 mb-1">Phone</label>
                        <input
                          type="text"
                          value={editForm.phone}
                          onChange={e => setEditForm(p => ({ ...p, phone: e.target.value }))}
                          className="w-full px-3 py-2 text-[13px] rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400"
                          placeholder="+880 1xxx xxxx"
                        />
                      </div>
                      <div>
                        <label className="block text-[12px] font-medium text-slate-600 mb-1">Email</label>
                        <input
                          type="email"
                          value={editForm.email}
                          onChange={e => { setEditForm(p => ({ ...p, email: e.target.value })); setEditErrors(p => ({ ...p, email: undefined })); }}
                          className={`w-full px-3 py-2 text-[13px] rounded-xl border ${editErrors.email ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400`}
                          placeholder="guest@email.com"
                        />
                        {editErrors.email && <p className="mt-1 text-[11.5px] text-red-500">{editErrors.email}</p>}
                      </div>
                    </div>
                  </div>
                </div>

                {/* ── Rooms ──────────────────────────────────── */}
                <div>
                  <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-3">
                    Rooms
                    <span className="ml-1.5 text-slate-300 font-normal normal-case tracking-normal">
                      ({editForm.rooms.length})
                    </span>
                  </p>

                  {/* _form error (e.g. partial-paid guard) */}
                  {editErrors._form && (
                    <div className="mb-3 px-3 py-2.5 bg-red-50 border border-red-200 rounded-xl text-[12px] text-red-600">
                      {editErrors._form}
                    </div>
                  )}

                  <div className="space-y-3">
                    {editForm.rooms.map((r, idx) => {
                      const rowErr  = editErrors.rooms?.[r.id];
                      const conflict  = editRoomConflicts[r.id];
                      const duplicate = editDuplicateConflicts[r.id];
                      const nights  = calcNights(r.checkIn, r.checkOut);
                      const subtotal = nights * (parseFloat(r.bookingRate) || 0);
                      return (
                        <div
                          key={r.id}
                          className={`border rounded-xl p-4 space-y-3 ${r.locked ? "opacity-60 bg-slate-50" : "bg-white"}`}
                        >
                          {/* Row header */}
                          <div className="flex items-center justify-between">
                            <span className="text-[12px] font-semibold text-slate-700">
                              Room {idx + 1}
                            </span>
                            <span className={`text-[10.5px] font-semibold px-2 py-0.5 rounded-full ${
                              r.status === "Confirmed"          ? "bg-emerald-50 text-emerald-700" :
                              r.status === "Checked In"         ? "bg-blue-50 text-blue-700"       :
                              r.status === "Checked Out"        ? "bg-slate-100 text-slate-500"    :
                              r.status === "Checked Out Early"  ? "bg-amber-50 text-amber-700"     :
                              "bg-slate-100 text-slate-400"
                            }`}>
                              {r.locked ? `🔒 Locked — ${r.status}` : r.status}
                            </span>
                          </div>

                          {/* 4-column grid: Room · Check-in · Check-out · Rate */}
                          <div className="grid grid-cols-2 gap-2.5">
                            <div>
                              <label className="block text-[11.5px] font-medium text-slate-500 mb-1">Room Number *</label>
                              <input
                                type="text"
                                value={r.room}
                                disabled={r.locked}
                                onChange={e => {
                                  const val = e.target.value;
                                  setEditForm(prev => ({
                                    ...prev,
                                    rooms: prev.rooms.map(row => row.id === r.id ? { ...row, room: val } : row),
                                  }));
                                  setEditErrors(prev => ({
                                    ...prev,
                                    rooms: { ...prev.rooms, [r.id]: { ...prev.rooms?.[r.id], room: undefined } },
                                  }));
                                }}
                                className={`w-full px-3 py-1.5 text-[13px] rounded-lg border ${rowErr?.room ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed`}
                                placeholder="204"
                              />
                              {rowErr?.room && <p className="mt-0.5 text-[11px] text-red-500">{rowErr.room}</p>}
                            </div>
                            <div>
                              <label className="block text-[11.5px] font-medium text-slate-500 mb-1">Rate / Night *</label>
                              <div className="relative">
                                <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[11px] text-slate-400 pointer-events-none">৳</span>
                                <input
                                  type="number"
                                  min={0}
                                  id={`edit-rate-input-${r.id}`}
                                  value={r.bookingRate}
                                  disabled={r.locked}
                                  onChange={e => {
                                    const val = e.target.value;
                                    setEditForm(prev => ({
                                      ...prev,
                                      rooms: prev.rooms.map(row => row.id === r.id ? { ...row, bookingRate: val } : row),
                                    }));
                                    // ENTRY-TIME floor check: flag a below-minimum rate the moment
                                    // it's typed, clear it the moment it's corrected (msg undefined).
                                    // Informational for admins (submit override still available);
                                    // the submit-time guard remains the backstop.
                                    const floor   = resolveCategoryFloor(r.room.trim(), rooms, categories);
                                    const rateNum = parseFloat(val);
                                    const msg = floor && !isNaN(rateNum) && rateNum < floor.minRate
                                      ? floorErrorMessage({
                                          rowId:        r.id,
                                          roomNumber:   r.room.trim(),
                                          categoryName: floor.categoryName,
                                          rate:         rateNum,
                                          minRate:      floor.minRate,
                                        })
                                      : undefined;
                                    setEditErrors(prev => ({
                                      ...prev,
                                      rooms: { ...prev.rooms, [r.id]: { ...prev.rooms?.[r.id], bookingRate: msg } },
                                    }));
                                  }}
                                  onWheel={e => (e.target as HTMLInputElement).blur()}
                                  className={`w-full pl-6 pr-2 py-1.5 text-[13px] rounded-lg border ${rowErr?.bookingRate ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none`}
                                  placeholder="0"
                                />
                              </div>
                              {/* parseFloat(r.bookingRate) mirrors the edit guard's rate expression; locked rows are never submitted */}
                              {!r.locked && (
                                <FloorHint floor={resolveCategoryFloor(r.room.trim(), rooms, categories)} rate={parseFloat(r.bookingRate)} />
                              )}
                              {rowErr?.bookingRate && <p className="mt-0.5 text-[11px] text-red-500">{rowErr.bookingRate}</p>}
                            </div>
                            <div>
                              <label className="block text-[11.5px] font-medium text-slate-500 mb-1">Check-in *</label>
                              <input
                                type="date"
                                value={r.checkIn}
                                disabled={r.locked}
                                onChange={e => {
                                  const val = e.target.value;
                                  setEditForm(prev => ({
                                    ...prev,
                                    rooms: prev.rooms.map(row => row.id === r.id ? { ...row, checkIn: val } : row),
                                  }));
                                  setEditErrors(prev => ({
                                    ...prev,
                                    rooms: { ...prev.rooms, [r.id]: { ...prev.rooms?.[r.id], checkIn: undefined } },
                                  }));
                                }}
                                className={`w-full px-2.5 py-1.5 text-[13px] rounded-lg border ${rowErr?.checkIn ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed`}
                              />
                              {rowErr?.checkIn && <p className="mt-0.5 text-[11px] text-red-500">{rowErr.checkIn}</p>}
                            </div>
                            <div>
                              <label className="block text-[11.5px] font-medium text-slate-500 mb-1">Check-out *</label>
                              <input
                                type="date"
                                value={r.checkOut}
                                disabled={r.locked}
                                onChange={e => {
                                  const val = e.target.value;
                                  setEditForm(prev => ({
                                    ...prev,
                                    rooms: prev.rooms.map(row => row.id === r.id ? { ...row, checkOut: val } : row),
                                  }));
                                  setEditErrors(prev => ({
                                    ...prev,
                                    rooms: { ...prev.rooms, [r.id]: { ...prev.rooms?.[r.id], checkOut: undefined } },
                                  }));
                                }}
                                className={`w-full px-2.5 py-1.5 text-[13px] rounded-lg border ${rowErr?.checkOut ? "border-red-400 bg-red-50" : "border-slate-200"} focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400 disabled:bg-slate-100 disabled:text-slate-400 disabled:cursor-not-allowed`}
                              />
                              {rowErr?.checkOut && <p className="mt-0.5 text-[11px] text-red-500">{rowErr.checkOut}</p>}
                            </div>
                          </div>

                          {/* Per-row summary strip */}
                          {nights > 0 && (
                            <p className="text-[11.5px] text-slate-400">
                              {nights} night{nights !== 1 ? "s" : ""} × ৳{(parseFloat(r.bookingRate) || 0).toLocaleString()} = {" "}
                              <span className="font-semibold text-slate-600">৳{subtotal.toLocaleString()}</span>
                            </p>
                          )}

                          {/* Conflict warnings (only for unlocked rows) */}
                          {!r.locked && conflict && (
                            <div className="px-3 py-2 bg-red-50 border border-red-200 rounded-lg text-[11.5px] text-red-600">
                              ⚠️ Conflict with booking {conflict.id} ({conflict.checkIn} – {conflict.checkOut})
                            </div>
                          )}
                          {!r.locked && duplicate && (
                            <div className="px-3 py-2 bg-red-50 border border-red-200 rounded-lg text-[11.5px] text-red-600">
                              ⚠️ Room {r.room} already appears in this booking with overlapping dates
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* ── Summary strip ──────────────────────────── */}
                {editForm.rooms.length > 0 && (
                  <div className="flex items-center justify-between px-4 py-3 bg-slate-50 rounded-xl border border-slate-200 text-[12px]">
                    <span className="text-slate-500">
                      {editForm.rooms.length} room{editForm.rooms.length !== 1 ? "s" : ""} ·{" "}
                      {editTotalNights} night{editTotalNights !== 1 ? "s" : ""} ·{" "}
                      {editForm.totalGuests} guest{editForm.totalGuests !== 1 ? "s" : ""}
                    </span>
                    <div className="text-right">
                      <span className="font-semibold text-slate-800">৳{editGrandTotal.toLocaleString()}</span>
                      {editTarget.amountPaid > 0 && (
                        <span className="text-slate-400 ml-2">
                          paid ৳{editTarget.amountPaid.toLocaleString()} · due ৳{Math.max(0, editGrandTotal - editTarget.amountPaid).toLocaleString()}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {/* ── Guests ─────────────────────────────────── */}
                <div>
                  <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-3">Guests</p>
                  <div className="space-y-3">
                    <div className="flex items-center gap-3">
                      <label className="text-[12px] font-medium text-slate-600 whitespace-nowrap">Total Guests</label>
                      <input
                        type="number"
                        min={1}
                        value={editGuestsDraft ?? String(editForm.totalGuests)}
                        onChange={e => {
                          const raw = e.target.value;
                          setEditGuestsDraft(raw);
                          const n = parseInt(raw, 10);
                          if (!isNaN(n) && n >= 1) setEditForm(p => ({ ...p, totalGuests: n }));
                        }}
                        onBlur={() => {
                          if (editGuestsDraft === null) return;
                          const n = parseInt(editGuestsDraft, 10);
                          setEditForm(p => ({ ...p, totalGuests: !isNaN(n) && n >= 1 ? n : 1 }));
                          setEditGuestsDraft(null);
                        }}
                        className="w-20 px-3 py-2 text-[13px] rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400"
                      />
                    </div>
                    {editForm.additionalGuests.map((g, i) => (
                      <div key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2 items-end">
                        <div>
                          {i === 0 && <label className="block text-[11.5px] text-slate-500 mb-1">Name</label>}
                          <input
                            type="text"
                            value={g.name}
                            onChange={e => updateEditGuest(i, "name", e.target.value)}
                            placeholder="Guest name"
                            className="w-full px-3 py-2 text-[13px] rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400"
                          />
                        </div>
                        <div>
                          {i === 0 && <label className="block text-[11.5px] text-slate-500 mb-1">Nationality</label>}
                          <input
                            type="text"
                            value={g.nationality}
                            onChange={e => updateEditGuest(i, "nationality", e.target.value)}
                            placeholder="Nationality"
                            className="w-full px-3 py-2 text-[13px] rounded-xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-violet-400/40 focus:border-violet-400"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => removeEditGuest(i)}
                          className="p-2 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                        >
                          <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      </div>
                    ))}
                    <button
                      type="button"
                      onClick={addEditGuest}
                      className="text-[12px] text-violet-600 hover:text-violet-700 font-medium flex items-center gap-1"
                    >
                      <svg xmlns="http://www.w3.org/2000/svg" className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                      </svg>
                      Add guest
                    </button>
                  </div>
                </div>

              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-3 px-6 pb-5 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={handleEditCancel}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleEditSubmit()}
                  disabled={!editHasChanges || editSaving || editHasConflicts}
                  className="px-5 py-2 text-[13px] font-semibold text-white bg-violet-600 hover:bg-violet-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {editSaving ? "Saving…" : "Save Changes"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          CANCEL ROOM MODAL  (Phase 7)
          Cancel a confirmed room, or record an early departure
          for a checked-in room. Optional refund creation.
      ══════════════════════════════════════════════════════ */}
      {cancelRoomModal && (() => {
        const m = cancelRoomModal;
        const isEarly = m.currentStatus === "Checked In";

        const earlyNightsCount = isEarly ? earlyNights(m.scheduledCheckOut, m.actualCheckOut, m.nights) : 0;
        const earlyDeduction = earlyNightsCount * m.bookingRate;
        const refundAmt = parseFloat(m.refundAmount) || 0;

        // ── Scenario detection (render-time) ────────────────────────────
        // isAdjustment  — newTotal >= paidAmount → no money owed back;
        //                 advance rolls forward against remaining rooms.
        // isOverpayment — newTotal < paidAmount  → guest is owed a refund;
        //                 Phase 8.6: method picker + Cancel & Disburse Now button.
        const liveBooking   = bookings.find(b => b.id === m.bookingRef);
        const removedAmount = isEarly
          ? earlyNightsCount * m.bookingRate   // only deducted nights
          : m.bookingRate * m.nights;          // full room contribution
        const currentTotal  = liveBooking?.totalAmount ?? 0;
        const currentPaid   = liveBooking?.amountPaid  ?? m.paidAmount;
        const newTotal      = currentTotal - removedAmount;
        const overpayment   = Math.max(0, currentPaid - newTotal);
        const isAdjustment  = overpayment === 0;
        const isOverpayment = overpayment > 0;
        // Due = total − paid (positive = still owed; negative = overpaid)
        const currentDue    = currentTotal - currentPaid;
        const newDue        = newTotal - currentPaid;

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={e => { if (e.target === e.currentTarget) setCancelRoomModal(null); }}
          >
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md flex flex-col">

              {/* Header */}
              <div className="flex items-start gap-3 px-6 pt-5 pb-4 border-b border-slate-100">
                <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 mt-0.5 ${isEarly ? "bg-orange-100" : "bg-rose-100"}`}>
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className={`w-4.5 h-4.5 ${isEarly ? "text-orange-600" : "text-rose-600"}`}>
                    <path d="M18 6L6 18M6 6l12 12"/>
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-[15px] font-bold text-slate-800">
                    {isEarly ? "Early Departure" : "Cancel Room"}
                  </h3>
                  <p className="text-[12px] text-slate-400 mt-0.5">Room {m.roomNumber} · {m.bookingRef}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setCancelRoomModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors flex-shrink-0"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </div>

              {/* Body */}
              <div className="px-6 py-5 space-y-4">

                {/* ── ADJUSTMENT BRANCH — no refund needed ──────────────────
                    newTotal >= paidAmount: guest's advance rolls forward.     */}
                {isAdjustment && (
                  <>
                    {/* Early departure: actual check-out date */}
                    {isEarly && (
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                          Actual Check-out Date <span className="text-rose-500">*</span>
                        </label>
                        <input
                          type="date"
                          max={m.scheduledCheckOut}
                          value={m.actualCheckOut}
                          onChange={e => {
                            const newDate = e.target.value;
                            setCancelRoomModal(prev => {
                              if (!prev) return null;
                              return { ...prev, actualCheckOut: newDate, error: null };
                            });
                          }}
                          className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-400 focus:border-transparent transition"
                        />
                        {m.actualCheckOut && m.scheduledCheckOut && m.actualCheckOut < m.scheduledCheckOut && (
                          <p className="text-[11.5px] text-orange-600 mt-1">
                            {earlyNightsCount} early night{earlyNightsCount !== 1 ? "s" : ""} deducted · ৳{earlyDeduction.toLocaleString()} reduction
                          </p>
                        )}
                      </div>
                    )}

                    {/* Read-only impact summary */}
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-1.5">
                      <p className="text-[10.5px] font-semibold text-slate-400 uppercase tracking-wide mb-2">No Refund Needed</p>
                      <div className="space-y-1.5 text-[12px]">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Total</span>
                          <span className="font-medium text-slate-700">
                            ৳{currentTotal.toLocaleString()} → ৳{newTotal.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{removedAmount.toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Paid</span>
                          <span className="font-medium text-slate-600">
                            ৳{currentPaid.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(unchanged)</span>
                          </span>
                        </div>
                        <div className="flex justify-between pt-1.5 border-t border-slate-200">
                          <span className="font-semibold text-slate-600">Due</span>
                          <span className="font-semibold text-slate-800">
                            ৳{currentDue.toLocaleString()} → ৳{newDue.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{removedAmount.toLocaleString()})</span>
                          </span>
                        </div>
                      </div>
                      <p className="text-[11px] text-slate-400 pt-1.5 border-t border-slate-200 mt-1">
                        Guest's existing advance payment applies to remaining rooms.
                      </p>
                    </div>

                    {/* Optional reason */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Reason <span className="text-[11px] font-normal text-slate-400">(optional)</span>
                      </label>
                      <textarea
                        rows={2}
                        placeholder="e.g. Guest cancelled due to change of plans"
                        value={m.refundReason}
                        onChange={e => setCancelRoomModal(prev => prev && { ...prev, refundReason: e.target.value })}
                        className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition resize-none"
                      />
                    </div>

                    {m.error && (
                      <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 px-3 py-2 rounded-lg">{m.error}</p>
                    )}
                  </>
                )}

                {/* ── OVERPAYMENT BRANCH — refund needed ────────────────────
                    newTotal < paidAmount: guest paid more than new total.
                    Blocked until per-room disbursement flow lands.           */}
                {isOverpayment && (
                  <>
                    {/* Early departure: actual check-out date */}
                    {isEarly && (
                      <div>
                        <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                          Actual Check-out Date <span className="text-rose-500">*</span>
                        </label>
                        <input
                          type="date"
                          max={m.scheduledCheckOut}
                          value={m.actualCheckOut}
                          onChange={e => setCancelRoomModal(prev => prev && { ...prev, actualCheckOut: e.target.value, error: null })}
                          className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-orange-400 focus:border-transparent transition"
                        />
                        {m.actualCheckOut && m.scheduledCheckOut && m.actualCheckOut < m.scheduledCheckOut && (
                          <p className="text-[11.5px] text-orange-600 mt-1">
                            {earlyNightsCount} early night{earlyNightsCount !== 1 ? "s" : ""} deducted · ৳{earlyDeduction.toLocaleString()} reduction
                          </p>
                        )}
                      </div>
                    )}

                    {/* Impact summary — overpayment highlighted */}
                    <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 space-y-1.5">
                      <p className="text-[10.5px] font-semibold text-rose-500 uppercase tracking-wide mb-2">Refund Needed</p>
                      <div className="space-y-1.5 text-[12px]">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Total</span>
                          <span className="font-medium text-slate-700">
                            ৳{currentTotal.toLocaleString()} → ৳{newTotal.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{removedAmount.toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Paid</span>
                          <span className="font-semibold text-rose-600">
                            ৳{currentPaid.toLocaleString()}
                            <span className="font-normal ml-1.5">(overpaid by ৳{overpayment.toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between pt-1.5 border-t border-rose-200">
                          <span className="font-semibold text-slate-600">Due</span>
                          <span className="font-semibold text-rose-700">
                            {currentDue >= 0 ? `৳${currentDue.toLocaleString()}` : `-৳${Math.abs(currentDue).toLocaleString()}`}
                            {" → "}
                            {newDue >= 0 ? `৳${newDue.toLocaleString()}` : `-৳${Math.abs(newDue).toLocaleString()}`}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Refund amount — read-only; always the full overpayment */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Refund Amount (BDT)
                      </label>
                      <div className="w-full px-3.5 py-2.5 text-[13.5px] font-semibold text-rose-700 bg-rose-50 border border-rose-200 rounded-lg">
                        ৳{overpayment.toLocaleString()}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1">
                        Fixed at overpayment — must be fully refunded to satisfy the balance constraint.
                      </p>
                    </div>

                    {/* Refund reason */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Refund Reason <span className="text-[11px] font-normal normal-case text-slate-400">(optional)</span>
                      </label>
                      <textarea
                        rows={2}
                        placeholder="e.g. Guest cancelled due to change of plans"
                        value={m.refundReason}
                        onChange={e => setCancelRoomModal(prev => prev && { ...prev, refundReason: e.target.value })}
                        disabled={m.submitting}
                        className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 transition resize-none disabled:opacity-60"
                      />
                    </div>

                    {/* Disbursement method — required for "Cancel & Disburse Now" */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Disbursement Method <span className="text-rose-500">*</span>
                      </label>
                      <select
                        value={m.disbursementMethod}
                        onChange={e => setCancelRoomModal(prev => prev && { ...prev, disbursementMethod: e.target.value as PaymentMethod | "", error: null })}
                        disabled={m.submitting}
                        className="w-full border border-slate-200 rounded-lg px-3.5 py-2.5 text-[13.5px] text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 disabled:opacity-60"
                      >
                        <option value="">Select method…</option>
                        {PAYMENT_METHODS.map(pm => (
                          <option key={pm} value={pm}>{PAYMENT_METHOD_LABELS[pm]}</option>
                        ))}
                      </select>
                    </div>

                    {/* Disbursement notes */}
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Notes <span className="text-[11px] font-normal normal-case text-slate-400">(optional — e.g. receipt #)</span>
                      </label>
                      <input
                        type="text"
                        value={m.disbursementNotes}
                        onChange={e => setCancelRoomModal(prev => prev && { ...prev, disbursementNotes: e.target.value })}
                        disabled={m.submitting}
                        placeholder="Receipt #1234"
                        className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-700 bg-white border border-slate-200 rounded-lg placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 transition disabled:opacity-60"
                      />
                    </div>

                    {m.error && (
                      <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 px-3 py-2 rounded-lg">{m.error}</p>
                    )}
                  </>
                )}

              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setCancelRoomModal(null)}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors"
                >
                  Keep Room
                </button>

                {/* Adjustment path — single primary button */}
                {isAdjustment && (
                  <button
                    type="button"
                    onClick={() => submitCancelRoom()}
                    disabled={m.submitting}
                    className={`px-5 py-2 text-[13px] font-semibold text-white rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                      isEarly ? "bg-orange-500 hover:bg-orange-600" : "bg-rose-500 hover:bg-rose-600"
                    }`}
                  >
                    {m.submitting ? "Processing…" : isEarly ? "Confirm Early Departure" : "Confirm Cancellation"}
                  </button>
                )}

                {/* Overpayment path — disburse-now is the only action */}
                {isOverpayment && (
                  <button
                    type="button"
                    onClick={() => submitCancelRoom("now")}
                    disabled={m.submitting || !m.disbursementMethod}
                    className="px-5 py-2 text-[13px] font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {m.submitting ? "Processing…" : `Cancel & Disburse ৳${overpayment.toLocaleString()} Now`}
                  </button>
                )}
              </div>

            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          EXTEND ROOM MODAL  (Phase 7)
          Extend a room's check-out date. Shows conflict warning
          and live extra nights / extra cost preview.
      ══════════════════════════════════════════════════════ */}
      {extendRoomModal && (() => {
        const m = extendRoomModal;
        const extraNights = m.newCheckOut > m.currentCheckOut
          ? Math.floor((new Date(`${m.newCheckOut}T12:00:00`).getTime() - new Date(`${m.currentCheckOut}T12:00:00`).getTime()) / 86_400_000)
          : 0;
        const extraCost = extraNights * m.bookingRate;
        // Client-side conflict preview (server does authoritative check)
        const conflictBooking = m.newCheckOut && m.currentCheckOut
          ? findRoomConflict(bookings, m.roomNumber, m.currentCheckOut, m.newCheckOut)
          : null;
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={e => { if (e.target === e.currentTarget) setExtendRoomModal(null); }}
          >
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md flex flex-col">

              {/* Header */}
              <div className="flex items-start gap-3 px-6 pt-5 pb-4 border-b border-slate-100">
                <div className="w-9 h-9 rounded-xl bg-violet-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4.5 h-4.5 text-violet-600">
                    <rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18M16 14h2M16 18h2"/>
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-[15px] font-bold text-slate-800">Extend Stay</h3>
                  <p className="text-[12px] text-slate-400 mt-0.5">Room {m.roomNumber} · {m.bookingRef}</p>
                </div>
                <button
                  type="button"
                  onClick={() => setExtendRoomModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors flex-shrink-0"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </div>

              {/* Body */}
              <div className="px-6 py-5 space-y-4">

                <div>
                  <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                    Current Check-out
                  </label>
                  <p className="text-[13.5px] font-medium text-slate-700">{formatDate(m.currentCheckOut)}</p>
                </div>

                <div>
                  <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                    New Check-out Date <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="date"
                    min={m.currentCheckOut}
                    value={m.newCheckOut}
                    onChange={e => setExtendRoomModal(prev => prev && { ...prev, newCheckOut: e.target.value, error: null })}
                    className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition"
                  />
                </div>

                {/* Live preview */}
                {extraNights > 0 && (
                  <div className="flex items-center gap-2 px-3 py-2 bg-violet-50 border border-violet-200 rounded-lg text-[12px]">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-violet-600 flex-shrink-0"><path d="M12 5v14M5 12h14"/></svg>
                    <span className="text-violet-700 font-medium">
                      +{extraNights} night{extraNights !== 1 ? "s" : ""} · +৳{extraCost.toLocaleString()} added to booking total
                    </span>
                  </div>
                )}

                {/* Client-side conflict warning */}
                {conflictBooking && (() => {
                  const conflictRoom = conflictBooking.rooms.find(r => r.roomNumber === m.roomNumber);
                  const dateRange = conflictRoom
                    ? `${conflictRoom.checkIn} → ${conflictRoom.checkOut}`
                    : null;
                  return (
                    <div className="flex items-start gap-2 px-3 py-2 bg-amber-50 border border-amber-200 rounded-lg text-[12px]">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>
                      <span className="text-amber-700 font-medium">
                        Room {m.roomNumber} is already booked during the extension window ({conflictBooking.id}{dateRange ? `: ${dateRange}` : ""}). Extension blocked.
                      </span>
                    </div>
                  );
                })()}

                {/* Error */}
                {m.error && (
                  <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 px-3 py-2 rounded-lg">{m.error}</p>
                )}
              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setExtendRoomModal(null)}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={submitExtendRoom}
                  disabled={m.submitting || !m.newCheckOut || m.newCheckOut <= m.currentCheckOut || !!conflictBooking}
                  className="px-5 py-2 text-[13px] font-semibold text-white bg-violet-600 hover:bg-violet-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {m.submitting ? "Extending…" : "Confirm Extension"}
                </button>
              </div>

            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          ADD ROOM BLOCK DIALOG
          Fixed overlay; opens when blockDialog !== null.
          Multi-category accordion: one section per room category,
          each with individual room checkboxes.
      ══════════════════════════════════════════════════════ */}
      {blockDialog && (() => {
        const bd = blockDialog;
        const blockNights = calcNights(bd.checkIn, bd.checkOut);
        const datesValid  = !!bd.checkIn && !!bd.checkOut && blockNights > 0;

        // Total rooms selected across all categories
        const totalSelected = Object.values(bd.sections).reduce(
          (sum, sec) => sum + sec.selected.size, 0
        );
        const isValid = datesValid && totalSelected > 0;

        // Sorted category list (same order as sections keys were inserted)
        const catKeys = Object.keys(bd.sections).sort();

        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40 backdrop-blur-sm">
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-lg flex flex-col max-h-[90vh] overflow-hidden">

              {/* Header */}
              <div className="flex items-start gap-3 px-6 pt-5 pb-4 border-b border-slate-100 flex-shrink-0">
                <div className="w-9 h-9 rounded-xl bg-violet-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4.5 h-4.5 text-violet-600">
                    <rect x="2" y="3" width="20" height="5" rx="1"/><rect x="2" y="10" width="20" height="5" rx="1"/><rect x="2" y="17" width="10" height="4" rx="1"/><path d="M18 19h4M20 17v4"/>
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-[15px] font-bold text-slate-800">
                    {bd.bookingContextRef ? `Add Room — ${bd.bookingContextRef}` : "Add Room Block"}
                  </h3>
                  <p className="text-[12px] text-slate-400 mt-0.5">
                    {bd.bookingContextRef
                      ? "Select rooms to add to this booking"
                      : "Select rooms across categories — one block per category will be created"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setBlockDialog(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors flex-shrink-0"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4">
                    <path d="M18 6L6 18M6 6l12 12"/>
                  </svg>
                </button>
              </div>

              {/* Scrollable body */}
              <div className="overflow-y-auto flex-1">
                <div className="px-6 py-5 space-y-4">

                  {/* Date row */}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Check-in <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="date"
                        value={bd.checkIn}
                        onChange={e => handleBlockDialogDateChange("checkIn", e.target.value)}
                        className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition"
                      />
                    </div>
                    <div>
                      <label className="block text-[11.5px] font-semibold text-slate-500 mb-1.5 uppercase tracking-wide">
                        Check-out <span className="text-rose-500">*</span>
                      </label>
                      <input
                        type="date"
                        min={bd.checkIn || TODAY}
                        value={bd.checkOut}
                        onChange={e => handleBlockDialogDateChange("checkOut", e.target.value)}
                        className="w-full px-3.5 py-2.5 text-[13.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition"
                      />
                    </div>
                  </div>

                  {/* Divider */}
                  <div className="border-t border-slate-100" />

                  {/* Category accordion sections */}
                  <div className="space-y-2">
                    {catKeys.map(cat => {
                      const sec       = bd.sections[cat];
                      const available = datesValid
                        ? findAvailableRoomsForCategory(rooms, bookings, form.rooms, cat, bd.checkIn, bd.checkOut)
                        : [];
                      const allSelected = available.length > 0 && available.every(r => sec.selected.has(r.roomNumber));
                      const noneSelected = sec.selected.size === 0;

                      return (
                        <div key={cat} className="border border-slate-200 rounded-xl overflow-hidden">
                          {/* Section header (always visible) */}
                          <button
                            type="button"
                            onClick={() => toggleBlockDialogSection(cat)}
                            className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 transition-colors"
                          >
                            {/* Chevron */}
                            <svg
                              viewBox="0 0 24 24"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="2.5"
                              strokeLinecap="round"
                              className={`w-4 h-4 text-slate-400 flex-shrink-0 transition-transform duration-150 ${sec.expanded ? "rotate-90" : ""}`}
                            >
                              <path d="M9 18l6-6-6-6"/>
                            </svg>

                            {/* Category name + availability badge */}
                            <span className="flex-1 text-[13.5px] font-semibold text-slate-800">{catDisplay(cat)}</span>
                            {datesValid && (
                              <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-full flex-shrink-0 ${
                                available.length > 0
                                  ? "bg-emerald-50 text-emerald-700"
                                  : "bg-slate-100 text-slate-400"
                              }`}>
                                {available.length} available
                              </span>
                            )}
                            {sec.selected.size > 0 && (
                              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-violet-100 text-violet-700 flex-shrink-0">
                                {sec.selected.size} selected
                              </span>
                            )}
                          </button>

                          {/* Expanded body */}
                          {sec.expanded && (
                            <div className="border-t border-slate-100 px-4 py-3 space-y-3 bg-slate-50/50">

                              {/* Rate input for this category */}
                              <div className="flex items-center gap-3">
                                <label className="text-[11.5px] font-semibold text-slate-500 uppercase tracking-wide flex-shrink-0">
                                  Rate / Night
                                </label>
                                <div className="relative w-36">
                                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 font-semibold pointer-events-none text-[13px]">৳</span>
                                  <input
                                    type="number"
                                    min={0}
                                    step="0.01"
                                    placeholder="0.00"
                                    value={sec.bookingRate}
                                    onChange={e => setBlockDialog(prev => {
                                      if (!prev) return null;
                                      return {
                                        ...prev,
                                        sections: {
                                          ...prev.sections,
                                          [cat]: { ...prev.sections[cat], bookingRate: e.target.value, rateEdited: true },
                                        },
                                      };
                                    })}
                                    onWheel={e => (e.target as HTMLInputElement).blur()}
                                    className="w-full pl-7 pr-3 py-1.5 text-[13px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-violet-400 focus:border-transparent transition [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                  />
                                </div>
                              </div>

                              {/* Category floor hint — the block rate feeds every row of this category */}
                              <FloorHint floor={resolveFloorBySlug(cat.toLowerCase(), categories)} rate={parseFloat(sec.bookingRate)} />

                              {/* Published hint + discount banner — parity with the single-room card */}
                              {(() => {
                                const published = getCategoryPrice(cat.toLowerCase(), categories);
                                const rate      = parseFloat(sec.bookingRate) || 0;
                                const disc      = calcDiscount(published, rate, blockNights);
                                return (
                                  <>
                                    {rate > 0 && rate !== published && (
                                      <p className="mt-1 text-[11px] text-slate-400">Published: ৳{published}</p>
                                    )}
                                    {disc.perNight > 0 && (
                                      <div className="flex items-center gap-2 text-[12px] font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5 flex-shrink-0">
                                          <path d="M20 12V22H4V12"/><path d="M22 7H2v5h20V7z"/><path d="M12 22V7"/><path d="M12 7H7.5a2.5 2.5 0 010-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 000-5C13 2 12 7 12 7z"/>
                                        </svg>
                                        <span>
                                          <span className="font-bold">{disc.pct}% discount</span>
                                          {" · "}৳{disc.perNight.toLocaleString()}/night off
                                          {blockNights > 0 && <span className="font-bold"> · Total saving: ৳{disc.totalSaving.toLocaleString()}</span>}
                                        </span>
                                      </div>
                                    )}
                                  </>
                                );
                              })()}

                              {/* Select all / Deselect all */}
                              {datesValid && available.length > 0 && (
                                <div className="flex items-center justify-between">
                                  <span className="text-[11.5px] text-slate-500">
                                    {available.length} room{available.length !== 1 ? "s" : ""} available
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => toggleBlockDialogSelectAll(cat, bd.checkIn, bd.checkOut, !allSelected)}
                                    className="text-[11.5px] font-medium text-violet-600 hover:text-violet-800 transition-colors"
                                  >
                                    {allSelected ? "Deselect all" : "Select all"}
                                  </button>
                                </div>
                              )}

                              {/* Room list */}
                              {!datesValid ? (
                                <p className="text-[12px] text-slate-400 italic py-1">Set dates above to see available rooms</p>
                              ) : available.length === 0 ? (
                                <p className="text-[12px] text-slate-400 italic py-1">No rooms available for these dates</p>
                              ) : (
                                <div className="space-y-1.5">
                                  {available.map(rm => (
                                    <label
                                      key={rm.roomNumber}
                                      className={`flex items-center gap-3 px-3 py-2.5 rounded-lg border cursor-pointer transition-colors select-none ${
                                        sec.selected.has(rm.roomNumber)
                                          ? "bg-violet-50 border-violet-200"
                                          : "bg-white border-slate-200 hover:bg-slate-50"
                                      }`}
                                    >
                                      <input
                                        type="checkbox"
                                        checked={sec.selected.has(rm.roomNumber)}
                                        onChange={e => {
                                          const checked = e.target.checked;
                                          setBlockDialog(prev => {
                                            if (!prev) return null;
                                            const existing = prev.sections[cat].selected;
                                            const next = new Set(existing);
                                            if (checked) next.add(rm.roomNumber);
                                            else next.delete(rm.roomNumber);
                                            return {
                                              ...prev,
                                              sections: {
                                                ...prev.sections,
                                                [cat]: { ...prev.sections[cat], selected: next },
                                              },
                                            };
                                          });
                                        }}
                                        className="w-4 h-4 rounded border-slate-300 text-violet-600 focus:ring-violet-400 focus:ring-offset-0 flex-shrink-0"
                                      />
                                      <span className="text-[13px] font-semibold text-slate-800 w-10 flex-shrink-0">
                                        {rm.roomNumber}
                                      </span>
                                      <span className="text-[12px] text-slate-400 flex-1 truncate">
                                        Floor {rm.floor} · {rm.capacity} pax · ৳{getCategoryPrice(rm.category?.toLowerCase() ?? "", categories).toLocaleString()}
                                      </span>
                                    </label>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* Footer */}
              <div className="flex-shrink-0 border-t border-slate-100">
                {/* Selection counter */}
                <div className="px-6 py-2.5 bg-slate-50 border-b border-slate-100">
                  <p className="text-[12px] text-slate-500">
                    {totalSelected === 0
                      ? "No rooms selected — pick rooms from the categories above"
                      : <><span className="font-semibold text-violet-700">{totalSelected} room{totalSelected !== 1 ? "s" : ""}</span> selected across {Object.values(bd.sections).filter(s => s.selected.size > 0).length} categor{Object.values(bd.sections).filter(s => s.selected.size > 0).length !== 1 ? "ies" : "y"}</>
                    }
                  </p>
                </div>
                <div className="flex items-center justify-end gap-3 px-6 py-4">
                  <button
                    type="button"
                    onClick={() => setBlockDialog(null)}
                    className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={confirmBlockDialog}
                    disabled={!isValid}
                    className="px-5 py-2 text-[13px] font-semibold text-white bg-violet-600 hover:bg-violet-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {bd.bookingContextRef
                      ? `Add ${totalSelected > 0 ? `${totalSelected} Room${totalSelected !== 1 ? "s" : ""}` : "Room"}`
                      : `Add ${totalSelected > 0 ? `${totalSelected} Room${totalSelected !== 1 ? "s" : ""}` : "Block"}`}
                  </button>
                </div>
              </div>

            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          MARK DISBURSED MODAL  (Phase 8.5)
          Sub-modal opened from the Timeline refund row.
          z-[70] — sits above the z-50 Timeline modal.
          ══════════════════════════════════════════════════════ */}
      {disburseModal && (() => {
        const m = disburseModal;
        return (
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center p-4"
            style={{ backgroundColor: "rgba(0,0,0,0.55)" }}
            onClick={() => !m.submitting && setDisburseModal(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-xl w-full max-w-sm"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
                <h2 className="text-[14px] font-semibold text-slate-800">Mark Refund Disbursed</h2>
                <button
                  onClick={() => !m.submitting && setDisburseModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </div>

              <div className="px-6 py-5 space-y-4">
                {/* Amount — read-only */}
                <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 text-center">
                  <p className="text-[10.5px] text-emerald-600 mb-0.5">Refund Amount</p>
                  <p className="text-[18px] font-bold text-emerald-700">৳{m.amount.toLocaleString()}</p>
                </div>

                {/* Disbursement method */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                    Disbursement Method <span className="text-rose-500">*</span>
                  </label>
                  <select
                    value={m.method}
                    onChange={e => setDisburseModal(prev => prev && { ...prev, method: e.target.value as PaymentMethod | "", error: null })}
                    disabled={m.submitting}
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-emerald-300 focus:border-emerald-400 disabled:opacity-60"
                  >
                    <option value="">Select method…</option>
                    {PAYMENT_METHODS.map(pm => (
                      <option key={pm} value={pm}>{PAYMENT_METHOD_LABELS[pm]}</option>
                    ))}
                  </select>
                </div>

                {/* Notes */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                    Notes <span className="text-[11px] font-normal text-slate-400">(optional — e.g. receipt #)</span>
                  </label>
                  <input
                    type="text"
                    value={m.notes}
                    onChange={e => setDisburseModal(prev => prev && { ...prev, notes: e.target.value })}
                    disabled={m.submitting}
                    placeholder="Receipt #1234"
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-emerald-300 focus:border-emerald-400 disabled:opacity-60"
                  />
                </div>

                {m.error && (
                  <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{m.error}</p>
                )}
              </div>

              {/* Footer */}
              <div className="px-6 pb-5 flex gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => !m.submitting && setDisburseModal(null)}
                  disabled={m.submitting}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50"
                >Cancel</button>
                <button
                  type="button"
                  onClick={submitDisburse}
                  disabled={m.submitting || !m.method}
                  className="px-5 py-2 text-[13px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {m.submitting ? "Processing…" : "Confirm Disbursement"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          DENY REFUND MODAL  (Phase 8.5)
          Sub-modal opened from the Timeline refund row.
          ══════════════════════════════════════════════════════ */}
      {denyModal && (() => {
        const m = denyModal;
        return (
          <div
            className="fixed inset-0 z-[70] flex items-center justify-center p-4"
            style={{ backgroundColor: "rgba(0,0,0,0.55)" }}
            onClick={() => !m.submitting && setDenyModal(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-xl w-full max-w-sm"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
                <h2 className="text-[14px] font-semibold text-slate-800">Deny Refund</h2>
                <button
                  onClick={() => !m.submitting && setDenyModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </div>

              <div className="px-6 py-5 space-y-4">
                {/* Amount — read-only */}
                <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3 text-center">
                  <p className="text-[10.5px] text-rose-500 mb-0.5">Refund Being Denied</p>
                  <p className="text-[18px] font-bold text-rose-700">৳{m.amount.toLocaleString()}</p>
                </div>

                {/* Reason */}
                <div>
                  <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                    Reason for Denial <span className="text-rose-500">*</span>
                  </label>
                  <textarea
                    rows={3}
                    value={m.reason}
                    onChange={e => setDenyModal(prev => prev && { ...prev, reason: e.target.value, error: null })}
                    disabled={m.submitting}
                    placeholder="e.g. No-show — non-refundable rate"
                    className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-300 focus:border-rose-400 resize-none disabled:opacity-60"
                  />
                </div>

                {m.error && (
                  <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{m.error}</p>
                )}
              </div>

              {/* Footer */}
              <div className="px-6 pb-5 flex gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => !m.submitting && setDenyModal(null)}
                  disabled={m.submitting}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50"
                >Cancel</button>
                <button
                  type="button"
                  onClick={submitDeny}
                  disabled={m.submitting || !m.reason.trim()}
                  className="px-5 py-2 text-[13px] font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {m.submitting ? "Denying…" : "Confirm Denial"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ══════════════════════════════════════════════════════
          CANCEL BOOKING MODAL  (Phase 8.5)
          Whole-booking cancellation for all-confirmed bookings.
          Branches on overpayment scenario (mirrors Phase 7 redesign).
          ══════════════════════════════════════════════════════ */}
      {cancelBookingModal && (() => {
        const m = cancelBookingModal;
        const overpayment        = Math.max(0, m.paidAmount - m.extrasTotal);
        const isAdjustment       = overpayment === 0;
        const isOverpayment      = overpayment > 0;
        // Due = total − paid (positive = owed; negative = overpaid)
        const currentDue         = m.totalAmount - m.paidAmount;
        const newDue             = m.extrasTotal - m.paidAmount;

        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4"
            style={{ backgroundColor: "rgba(0,0,0,0.45)" }}
            onClick={() => !m.submitting && setCancelBookingModal(null)}
          >
            <div
              className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto"
              onClick={e => e.stopPropagation()}
            >
              {/* Header */}
              <div className="flex items-center justify-between px-6 pt-5 pb-4 border-b border-slate-100">
                <div>
                  <h2 className="text-[14px] font-semibold text-slate-800">
                    Cancel Booking
                    <span className="text-slate-400 font-normal ml-1.5">
                      {m.bookingRef} · {m.rooms.length} room{m.rooms.length !== 1 ? "s" : ""}
                    </span>
                  </h2>
                  <p className="text-[11.5px] text-slate-500 mt-0.5">{m.guestName}</p>
                </div>
                <button
                  onClick={() => !m.submitting && setCancelBookingModal(null)}
                  className="w-7 h-7 flex items-center justify-center rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-600 transition-colors"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                </button>
              </div>

              <div className="px-6 py-5 space-y-4">

                {/* Rooms being cancelled */}
                <div>
                  <p className="text-[10.5px] font-semibold text-slate-400 uppercase tracking-wide mb-2">
                    {m.rooms.length} Room{m.rooms.length !== 1 ? "s" : ""} Will Be Cancelled
                  </p>
                  <div className="space-y-1">
                    {m.rooms.map(r => (
                      <div key={r.id} className="flex items-center gap-2 text-[11.5px] text-slate-600 bg-slate-50 rounded-lg px-3 py-1.5">
                        <span className="font-semibold">Room {r.roomNumber}</span>
                        <span className="text-slate-400">·</span>
                        <span>{catDisplay(r.roomCategory)}</span>
                        <span className="text-slate-400">·</span>
                        <span>{r.checkIn} → {r.checkOut}</span>
                        <span className="ml-auto font-medium text-slate-500">
                          ৳{(r.bookingRate * r.nights).toLocaleString()}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* ── ADJUSTMENT BRANCH ── */}
                {isAdjustment && (
                  <>
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-1.5">
                      <p className="text-[10.5px] font-semibold text-slate-400 uppercase tracking-wide mb-2">No Refund Needed</p>
                      <div className="space-y-1.5 text-[12px]">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Total</span>
                          <span className="font-medium text-slate-700">
                            ৳{m.totalAmount.toLocaleString()} → ৳{m.extrasTotal.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{(m.totalAmount - m.extrasTotal).toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Paid</span>
                          <span className="font-medium text-slate-600">
                            ৳{m.paidAmount.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(unchanged)</span>
                          </span>
                        </div>
                        <div className="flex justify-between pt-1.5 border-t border-slate-200">
                          <span className="font-semibold text-slate-600">Due</span>
                          <span className="font-semibold text-slate-800">
                            ৳{currentDue.toLocaleString()} → ৳{newDue.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{(m.totalAmount - m.extrasTotal).toLocaleString()})</span>
                          </span>
                        </div>
                      </div>
                      {m.paidAmount > 0 && (
                        <p className="text-[11px] text-slate-400 pt-1.5 border-t border-slate-200 mt-1">
                          Guest&apos;s existing advance applies to extras / no further action needed.
                        </p>
                      )}
                    </div>

                    <div>
                      <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                        Reason <span className="text-[11px] font-normal text-slate-400">(optional)</span>
                      </label>
                      <textarea
                        rows={2}
                        value={m.refundReason}
                        onChange={e => setCancelBookingModal(prev => prev && { ...prev, refundReason: e.target.value })}
                        disabled={m.submitting}
                        placeholder="e.g. Guest cancelled — full refund per policy"
                        className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 resize-none disabled:opacity-60"
                      />
                    </div>

                    {m.error && (
                      <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-4 py-3">{m.error}</p>
                    )}
                  </>
                )}

                {/* ── OVERPAYMENT BRANCH ── */}
                {isOverpayment && (
                  <>
                    <div className="bg-rose-50 border border-rose-200 rounded-xl p-4 space-y-1.5">
                      <p className="text-[10.5px] font-semibold text-rose-500 uppercase tracking-wide mb-2">Refund Needed</p>
                      <div className="space-y-1.5 text-[12px]">
                        <div className="flex justify-between">
                          <span className="text-slate-500">Total</span>
                          <span className="font-medium text-slate-700">
                            ৳{m.totalAmount.toLocaleString()} → ৳{m.extrasTotal.toLocaleString()}
                            <span className="text-slate-400 ml-1.5 font-normal">(-৳{(m.totalAmount - m.extrasTotal).toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between">
                          <span className="text-slate-500">Paid</span>
                          <span className="font-semibold text-rose-600">
                            ৳{m.paidAmount.toLocaleString()}
                            <span className="font-normal ml-1.5">(overpaid by ৳{overpayment.toLocaleString()})</span>
                          </span>
                        </div>
                        <div className="flex justify-between pt-1.5 border-t border-rose-200">
                          <span className="font-semibold text-slate-600">Due</span>
                          <span className="font-semibold text-rose-700">
                            {currentDue >= 0 ? `৳${currentDue.toLocaleString()}` : `-৳${Math.abs(currentDue).toLocaleString()}`}
                            {" → "}
                            {newDue >= 0 ? `৳${newDue.toLocaleString()}` : `-৳${Math.abs(newDue).toLocaleString()}`}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Refund amount — read-only; always the full overpayment */}
                    <div>
                      <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">Refund Amount (BDT)</label>
                      <div className="w-full border border-rose-200 rounded-xl px-3 py-2 text-[13px] font-semibold text-rose-700 bg-rose-50">
                        ৳{overpayment.toLocaleString()}
                      </div>
                      <p className="text-[11px] text-slate-400 mt-1">
                        Fixed at overpayment — must be fully refunded to satisfy the balance constraint.
                      </p>
                    </div>

                    {/* Refund reason */}
                    <div>
                      <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                        Refund Reason <span className="text-[11px] font-normal text-slate-400">(optional)</span>
                      </label>
                      <textarea
                        rows={2}
                        value={m.refundReason}
                        onChange={e => setCancelBookingModal(prev => prev && { ...prev, refundReason: e.target.value })}
                        disabled={m.submitting}
                        placeholder="e.g. Guest cancelled — full refund per policy"
                        className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 resize-none disabled:opacity-60"
                      />
                    </div>

                    {/* Disbursement method — required for "Cancel & Disburse Now" */}
                    <div>
                      <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                        Disbursement Method <span className="text-rose-500">*</span>
                      </label>
                      <select
                        value={m.disbursementMethod}
                        onChange={e => setCancelBookingModal(prev => prev && { ...prev, disbursementMethod: e.target.value as PaymentMethod | "", error: null })}
                        disabled={m.submitting}
                        className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 bg-white focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 disabled:opacity-60"
                      >
                        <option value="">Select method…</option>
                        {PAYMENT_METHODS.map(pm => (
                          <option key={pm} value={pm}>{PAYMENT_METHOD_LABELS[pm]}</option>
                        ))}
                      </select>
                    </div>

                    {/* Disbursement notes */}
                    <div>
                      <label className="block text-[12px] font-semibold text-slate-700 mb-1.5">
                        Notes <span className="text-[11px] font-normal text-slate-400">(optional — e.g. receipt #)</span>
                      </label>
                      <input
                        type="text"
                        value={m.disbursementNotes}
                        onChange={e => setCancelBookingModal(prev => prev && { ...prev, disbursementNotes: e.target.value })}
                        disabled={m.submitting}
                        placeholder="Receipt #1234"
                        className="w-full border border-slate-200 rounded-xl px-3 py-2 text-[13px] text-slate-700 placeholder-slate-300 focus:outline-none focus:ring-2 focus:ring-rose-200 focus:border-rose-400 disabled:opacity-60"
                      />
                    </div>

                    {m.error && (
                      <p className="text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-xl px-4 py-3">{m.error}</p>
                    )}
                  </>
                )}

              </div>

              {/* Footer */}
              <div className="px-6 pb-5 flex gap-2 justify-end">
                <button
                  type="button"
                  onClick={() => !m.submitting && setCancelBookingModal(null)}
                  disabled={m.submitting}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-xl transition-colors disabled:opacity-50"
                >Keep Booking</button>

                {/* Adjustment path — single primary button */}
                {isAdjustment && (
                  <button
                    type="button"
                    onClick={() => submitCancelBooking()}
                    disabled={m.submitting}
                    className="px-5 py-2 text-[13px] font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {m.submitting ? "Cancelling…" : `Cancel All ${m.rooms.length} Room${m.rooms.length !== 1 ? "s" : ""}`}
                  </button>
                )}

                {/* Overpayment path — disburse-now is the only action */}
                {isOverpayment && (
                  <button
                    type="button"
                    onClick={() => submitCancelBooking("now")}
                    disabled={m.submitting || !m.disbursementMethod}
                    className="px-5 py-2 text-[13px] font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {m.submitting ? "Cancelling…" : `Cancel & Disburse ৳${overpayment.toLocaleString()} Now`}
                  </button>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {bulkCheckinModal.open && (() => {
        const booking = bookings.find(b => b.id === bulkCheckinModal.bookingId);
        const roomDetails = bulkCheckinModal.roomIds.flatMap(id => {
          const r = booking?.rooms.find(rm => rm.id === id);
          return r ? [r] : [];
        });
        const today = new Date().toISOString().slice(0, 10);
        const hasFutureDate = roomDetails.some(r => r.checkInISO > today);
        const isSubmitting = bulkCheckinModal.status === "submitting";
        const closeFn = () => setBulkCheckinModal(prev => ({ ...prev, open: false, status: "idle", failures: [], errorMessage: null }));
        const n = bulkCheckinModal.roomIds.length;
        const confirmLabel = bulkCheckinModal.status === "hard-error" ? "Retry" : `Confirm Check In (${n})`;
        return (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
            onClick={e => { if (!isSubmitting && e.target === e.currentTarget) closeFn(); }}
          >
            <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md flex flex-col">

              {/* Header */}
              <div className="flex items-start gap-3 px-6 pt-5 pb-4 border-b border-slate-100">
                <div className="w-9 h-9 rounded-xl bg-emerald-100 flex items-center justify-center flex-shrink-0 mt-0.5">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4.5 h-4.5 text-emerald-600">
                    <path d="M20 6L9 17l-5-5"/>
                  </svg>
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-[15px] font-bold text-slate-800">
                    Check in {n} room{n !== 1 ? "s" : ""} from {bulkCheckinModal.bookingId}
                  </h3>
                  <p className="text-[12px] text-slate-400 mt-0.5">{booking?.guestName}</p>
                </div>
                {!isSubmitting && (
                  <button
                    type="button"
                    onClick={closeFn}
                    className="w-7 h-7 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors flex-shrink-0"
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4"><path d="M18 6L6 18M6 6l12 12"/></svg>
                  </button>
                )}
              </div>

              {/* Body */}
              <div className="px-6 py-5 space-y-4">

                {/* Room list */}
                <div className="max-h-60 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-xl">
                  {roomDetails.map(r => {
                    const isFuture = r.checkInISO > today;
                    const nights = Math.round(
                      (new Date(`${r.checkOutISO}T12:00:00`).getTime() - new Date(`${r.checkInISO}T12:00:00`).getTime()) / 86_400_000
                    );
                    return (
                      <div key={r.id} className="flex items-center gap-2 px-3 py-2.5">
                        <div className="flex-1 min-w-0">
                          <p className="text-[12.5px] font-semibold text-slate-800">
                            Room {r.roomNumber} ({catDisplay(r.roomCategory)})
                          </p>
                          <p className="text-[11px] text-slate-500 mt-0.5">
                            {r.checkIn} → {r.checkOut} · {nights} night{nights !== 1 ? "s" : ""}
                          </p>
                        </div>
                        {isFuture && (
                          <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded whitespace-nowrap">
                            Future date
                          </span>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Future-date warning + override */}
                {hasFutureDate && (
                  <div className="space-y-2">
                    <div className="flex items-start gap-2 px-3 py-2.5 bg-amber-50 border border-amber-200 rounded-xl text-[12px]">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-4 h-4 text-amber-600 flex-shrink-0 mt-0.5"><path d="M12 9v4M12 17h.01"/><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/></svg>
                      <span className="text-amber-700">
                        Some rooms are scheduled for future dates. By default, future-dated rooms cannot be checked in early.
                      </span>
                    </div>
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={bulkCheckinModal.forceFuture}
                        onChange={e => setBulkCheckinModal(prev => ({ ...prev, forceFuture: e.target.checked }))}
                        className="w-3.5 h-3.5 accent-amber-600"
                      />
                      <span className="text-[12px] text-slate-700">Override warning and check in early</span>
                    </label>
                  </div>
                )}

                {/* Soft failure list */}
                {bulkCheckinModal.status === "soft-failure" && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4 text-rose-600 flex-shrink-0"><path d="M18 6L6 18M6 6l12 12"/></svg>
                      <p className="text-[12.5px] font-semibold text-rose-700">Could not check in the selected rooms:</p>
                    </div>
                    <div className="divide-y divide-slate-100 border border-rose-200 rounded-xl">
                      {bulkCheckinModal.failures.map((f, i) => (
                        <div key={i} className="flex items-start gap-2 px-3 py-2">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-3.5 h-3.5 text-rose-500 flex-shrink-0 mt-0.5"><path d="M18 6L6 18M6 6l12 12"/></svg>
                          <p className="text-[11.5px] text-slate-700">
                            <span className="font-semibold">Room {f.roomNumber}</span> — {f.reason}
                          </p>
                        </div>
                      ))}
                    </div>
                    <p className="text-[11.5px] text-slate-500">Adjust your selection and try again.</p>
                  </div>
                )}

                {/* Hard error */}
                {bulkCheckinModal.status === "hard-error" && (
                  <div className="flex items-start gap-2 px-3 py-2.5 bg-rose-50 border border-rose-200 rounded-xl">
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" className="w-4 h-4 text-rose-600 flex-shrink-0 mt-0.5"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    <p className="text-[12px] text-rose-700">{bulkCheckinModal.errorMessage}</p>
                  </div>
                )}

              </div>

              {/* Footer */}
              <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-slate-100">
                <button
                  type="button"
                  onClick={closeFn}
                  disabled={isSubmitting}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:text-slate-800 hover:bg-slate-100 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                >Cancel</button>
                <button
                  type="button"
                  onClick={submitBulkCheckin}
                  disabled={isSubmitting || (hasFutureDate && !bulkCheckinModal.forceFuture && bulkCheckinModal.status === "idle")}
                  className="px-5 py-2 text-[13px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl transition-colors disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-2"
                >
                  {isSubmitting && (
                    <svg className="w-3.5 h-3.5 animate-spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>
                  )}
                  {isSubmitting ? "Checking in…" : confirmLabel}
                </button>
              </div>

            </div>
          </div>
        );
      })()}

      <ConfirmDialog
        open={!!confirm}
        title={confirm?.title ?? ""}
        message={confirm?.message ?? ""}
        confirmLabel={confirm?.confirmLabel ?? "Confirm"}
        tone={confirm?.tone ?? "normal"}
        busy={confirmBusy}
        onCancel={() => { if (!confirmBusy) setConfirm(null); }}
        onConfirm={async () => {
          if (!confirm) return;
          setConfirmBusy(true);
          try { await confirm.onConfirm(); } finally { setConfirmBusy(false); setConfirm(null); }
        }}
      />

    </div>
  );
}

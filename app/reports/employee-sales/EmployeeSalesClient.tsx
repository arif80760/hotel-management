"use client";

// app/reports/employee-sales/EmployeeSalesClient.tsx
//
// ─── EMPLOYEE SALES REPORT ───────────────────────────────────────────────────
//
// Per-employee sales attribution over bookings.booked_by_employee_id.
//
// SALES BASIS — "BOOKED" (a THIRD basis, distinct from EARNED and RECEIVED;
// per the two-bases rule the basis is printed on the page):
//   net room sales = total_amount − additional_discount_amount
//   • EXCLUDES extra_charge (extras are not room revenue)
//   • wholly INDEPENDENT of payments — an advance or checkout payment must
//     never double-count a sale
//   • cancelled bookings excluded; no_show INCLUDED (its waived balance
//     already flows through additional_discount — the formula handles it)
//
// Grouping date = booking CREATION date in Dhaka:
//   (created_at AT TIME ZONE 'Asia/Dhaka')::date — computed client-side with
//   Intl timeZone "Asia/Dhaka", never raw local/UTC dates (UTC trap).
//   The created_at range filter uses explicit +06:00 bounds so the DB window
//   is exactly the chosen Dhaka-date window.
//
// Row counts: the booking fetch goes through lib/paged.ts (rev 46 rule) with
// a stable order ending in .order("id").

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { supabase }   from "@/lib/supabase";
import { paged }      from "@/lib/paged";
import { formatTaka } from "@/lib/invoiceUtils";

// ─────────────────────────────────────────────────────────────
// TYPES
// ─────────────────────────────────────────────────────────────

type ReportRow = {
  id:                         string;
  booking_ref:                string;
  status:                     string;
  created_at:                 string;
  total_amount:               number;
  additional_discount_amount: number | null;
  booked_by_employee_id:      string | null;
  booked_by:                  { full_name: string } | null;
  booking_rooms:              { nights: number; status: string }[];
  guests:                     { name: string } | null;
};

type EmployeeAgg = {
  key:       string;   // employees.id or "unassigned"
  name:      string;
  bookings:  number;
  roomNights: number;
  netSales:  number;
  rows:      ReportRow[];
};

type Preset = "today" | "month" | "year" | "custom";

// ─────────────────────────────────────────────────────────────
// DHAKA DATE HELPERS
// ─────────────────────────────────────────────────────────────

// en-CA → "YYYY-MM-DD"
const DHAKA_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka" });

/** Today's calendar date in Dhaka (never the machine/UTC date). */
function dhakaToday(): string {
  return DHAKA_FMT.format(new Date());
}

/** A timestamptz's calendar date in Dhaka. */
function dhakaDateOf(isoTs: string): string {
  return DHAKA_FMT.format(new Date(isoTs));
}

/** ISO date + n days (noon-anchored per the date rule). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00`);
  d.setDate(d.getDate() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function formatDateDisplay(iso: string): string {
  return new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", {
    month: "short", day: "numeric", year: "numeric",
  });
}

// ─────────────────────────────────────────────────────────────
// COMPONENT
// ─────────────────────────────────────────────────────────────

export default function EmployeeSalesClient() {
  const [preset,     setPreset]     = useState<Preset>("month");
  const [customFrom, setCustomFrom] = useState<string>(dhakaToday());
  const [customTo,   setCustomTo]   = useState<string>(dhakaToday());
  const [loading,    setLoading]    = useState(false);
  const [error,      setError]      = useState<string>("");
  const [rows,       setRows]       = useState<ReportRow[]>([]);
  const [expanded,   setExpanded]   = useState<string | null>(null);

  // ── Resolve the Dhaka-date window [from, to] (inclusive) ─────
  const { from, to } = useMemo(() => {
    const today = dhakaToday();
    switch (preset) {
      case "today": return { from: today, to: today };
      case "month": return { from: `${today.slice(0, 7)}-01`, to: today };
      case "year":  return { from: `${today.slice(0, 4)}-01-01`, to: today };
      case "custom":
      default:      return { from: customFrom, to: customTo };
    }
  }, [preset, customFrom, customTo]);

  // ── Fetch bookings created in the window (paged; rev 46 rule) ─
  const fetchReport = useCallback(async () => {
    if (!from || !to || from > to) return;
    setLoading(true);
    setError("");
    try {
      // Dhaka date window → exact timestamptz bounds (Dhaka is UTC+6, no DST).
      const startUTC   = `${from}T00:00:00+06:00`;
      const endUTCExcl = `${addDays(to, 1)}T00:00:00+06:00`;

      const data = await paged<ReportRow>((a, b) =>
        supabase
          .from("bookings")
          .select(`
            id, booking_ref, status, created_at,
            total_amount, additional_discount_amount,
            booked_by_employee_id,
            booked_by:employees!booked_by_employee_id ( full_name ),
            booking_rooms ( nights, status ),
            guests!primary_guest_id ( name )
          `)
          .gte("created_at", startUTC)
          .lt("created_at", endUTCExcl)
          .neq("status", "cancelled")
          .order("created_at", { ascending: false })
          .order("id")
          .range(a, b) as unknown as PromiseLike<{ data: ReportRow[] | null; error: { message: string } | null }>,
      );
      setRows(data);
      setExpanded(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load the report.");
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => { void fetchReport(); }, [fetchReport]);

  // ── Aggregate per employee ───────────────────────────────────
  const { aggregates, totals } = useMemo(() => {
    const byKey = new Map<string, EmployeeAgg>();
    for (const r of rows) {
      const key  = r.booked_by_employee_id ?? "unassigned";
      const name = r.booked_by?.full_name ?? "Unassigned";
      let agg = byKey.get(key);
      if (!agg) {
        agg = { key, name, bookings: 0, roomNights: 0, netSales: 0, rows: [] };
        byKey.set(key, agg);
      }
      agg.bookings += 1;
      agg.roomNights += (r.booking_rooms ?? [])
        .filter(br => br.status !== "cancelled")
        .reduce((s, br) => s + (br.nights ?? 0), 0);
      agg.netSales += r.total_amount - (r.additional_discount_amount ?? 0);
      agg.rows.push(r);
    }
    const list = [...byKey.values()].sort((a, b) => {
      // Unassigned sinks to the bottom; otherwise highest sales first.
      if (a.key === "unassigned") return 1;
      if (b.key === "unassigned") return -1;
      return b.netSales - a.netSales;
    });
    const t = list.reduce(
      (acc, e) => ({
        bookings:   acc.bookings   + e.bookings,
        roomNights: acc.roomNights + e.roomNights,
        netSales:   acc.netSales   + e.netSales,
      }),
      { bookings: 0, roomNights: 0, netSales: 0 },
    );
    return { aggregates: list, totals: t };
  }, [rows]);

  /** Per-booking net sales — the drill-down lists must sum to the row total. */
  const bookingNet = (r: ReportRow) => r.total_amount - (r.additional_discount_amount ?? 0);

  const presetBtn = (p: Preset, label: string) => (
    <button
      key={p}
      onClick={() => setPreset(p)}
      className={`px-3.5 py-2 text-[12.5px] font-semibold rounded-lg border transition-colors
        ${preset === p
          ? "bg-slate-800 text-white border-slate-800"
          : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="p-6 max-w-6xl mx-auto space-y-5">

      {/* ── Header ── */}
      <div>
        <h1 className="text-xl font-bold text-slate-900">Employee Sales Report</h1>
        <p className="text-[12.5px] text-slate-500 mt-1">
          Sales credit per employee from the Booked By attribution on each booking.
        </p>
      </div>

      {/* ── Filters ── */}
      <div className="flex flex-wrap items-center gap-2">
        {presetBtn("today", "Today")}
        {presetBtn("month", "This Month")}
        {presetBtn("year",  "This Year")}
        {presetBtn("custom", "Custom")}
        {preset === "custom" && (
          <div className="flex items-center gap-2 ml-1">
            <input
              type="date"
              value={customFrom}
              onChange={e => setCustomFrom(e.target.value)}
              className="px-3 py-2 text-[12.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
            />
            <span className="text-slate-400 text-[12px]">to</span>
            <input
              type="date"
              value={customTo}
              onChange={e => setCustomTo(e.target.value)}
              className="px-3 py-2 text-[12.5px] text-slate-800 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400"
            />
          </div>
        )}
        <span className="ml-auto text-[12px] text-slate-500">
          {formatDateDisplay(from)}{from !== to ? ` – ${formatDateDisplay(to)}` : ""}
        </span>
      </div>

      {/* ── Sales-basis caption (printed per the two-bases rule) ── */}
      <div className="text-[11.5px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-4 py-2.5 leading-relaxed">
        <span className="font-semibold text-slate-600">Basis: BOOKED</span> — net room
        sales = booking total − additional discount, <em>excluding</em> extra charges
        and independent of payments received. Grouped by booking <em>creation</em> date
        (Asia/Dhaka). Cancelled bookings excluded; no-shows included (their waived
        balance already flows through the discount). This is a third basis — never
        compare these figures with EARNED (Room Analytics) or RECEIVED (Revenue
        Report / Cashbook) figures.
      </div>

      {error && (
        <div className="text-[12.5px] text-rose-700 bg-rose-50 border border-rose-200 rounded-lg px-4 py-3">
          {error}
        </div>
      )}

      {/* ── Summary tiles ── */}
      <div className="grid grid-cols-3 gap-4">
        {[
          { label: "Bookings",        value: totals.bookings.toLocaleString() },
          { label: "Room Nights",     value: totals.roomNights.toLocaleString() },
          { label: "Net Room Sales",  value: formatTaka(totals.netSales) },
        ].map(t => (
          <div key={t.label} className="bg-white border border-slate-200 rounded-xl px-5 py-4">
            <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest">{t.label}</p>
            <p className="text-lg font-bold text-slate-900 mt-1 tabular-nums">{loading ? "…" : t.value}</p>
          </div>
        ))}
      </div>

      {/* ── Per-employee table ── */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="bg-slate-50 border-b border-slate-200 text-[11px] uppercase tracking-wide text-slate-500">
              <th className="text-left  px-5 py-3 font-semibold">Employee</th>
              <th className="text-right px-5 py-3 font-semibold">Bookings</th>
              <th className="text-right px-5 py-3 font-semibold">Room Nights</th>
              <th className="text-right px-5 py-3 font-semibold">Net Room Sales</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr><td colSpan={4} className="px-5 py-8 text-center text-slate-400">Loading…</td></tr>
            )}
            {!loading && aggregates.length === 0 && (
              <tr><td colSpan={4} className="px-5 py-8 text-center text-slate-400">
                No bookings created in this period.
              </td></tr>
            )}
            {!loading && aggregates.map(agg => (
              <Fragment key={agg.key}>
                <tr
                  onClick={() => setExpanded(expanded === agg.key ? null : agg.key)}
                  className="border-b border-slate-100 hover:bg-amber-50/40 cursor-pointer transition-colors"
                >
                  <td className="px-5 py-3">
                    <span className={`font-semibold ${agg.key === "unassigned" ? "text-slate-400 italic" : "text-slate-800"}`}>
                      {agg.name}
                    </span>
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                      className={`inline w-3 h-3 ml-2 text-slate-400 transition-transform ${expanded === agg.key ? "rotate-180" : ""}`}>
                      <path d="M6 9l6 6 6-6"/>
                    </svg>
                  </td>
                  <td className="px-5 py-3 text-right tabular-nums">{agg.bookings.toLocaleString()}</td>
                  <td className="px-5 py-3 text-right tabular-nums">{agg.roomNights.toLocaleString()}</td>
                  <td className="px-5 py-3 text-right tabular-nums font-semibold">{formatTaka(agg.netSales)}</td>
                </tr>

                {/* Drill-down: the booking list behind this row — sums to the row total */}
                {expanded === agg.key && (
                  <tr className="border-b border-slate-100">
                    <td colSpan={4} className="px-5 py-3 bg-slate-50/60">
                      <table className="w-full text-[12px]">
                        <thead>
                          <tr className="text-[10.5px] uppercase tracking-wide text-slate-400">
                            <th className="text-left  py-1.5 font-semibold">Booking</th>
                            <th className="text-left  py-1.5 font-semibold">Guest</th>
                            <th className="text-left  py-1.5 font-semibold">Created (Dhaka)</th>
                            <th className="text-left  py-1.5 font-semibold">Status</th>
                            <th className="text-right py-1.5 font-semibold">Nights</th>
                            <th className="text-right py-1.5 font-semibold">Net Sales</th>
                          </tr>
                        </thead>
                        <tbody>
                          {agg.rows.map(r => (
                            <tr key={r.id} className="border-t border-slate-100">
                              <td className="py-1.5">
                                <a href={`/bookings?q=${encodeURIComponent(r.booking_ref)}`}
                                  className="text-amber-700 hover:underline font-medium">
                                  {r.booking_ref}
                                </a>
                              </td>
                              <td className="py-1.5 text-slate-700">{r.guests?.name ?? "—"}</td>
                              <td className="py-1.5 text-slate-500">{formatDateDisplay(dhakaDateOf(r.created_at))}</td>
                              <td className="py-1.5 text-slate-500 capitalize">{r.status.replace(/_/g, " ")}</td>
                              <td className="py-1.5 text-right tabular-nums">
                                {(r.booking_rooms ?? []).filter(br => br.status !== "cancelled").reduce((s, br) => s + (br.nights ?? 0), 0)}
                              </td>
                              <td className="py-1.5 text-right tabular-nums">{formatTaka(bookingNet(r))}</td>
                            </tr>
                          ))}
                          <tr className="border-t-2 border-slate-200 font-semibold">
                            <td colSpan={5} className="py-1.5 text-right text-slate-600">Subtotal</td>
                            <td className="py-1.5 text-right tabular-nums">
                              {formatTaka(agg.rows.reduce((s, r) => s + bookingNet(r), 0))}
                            </td>
                          </tr>
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}

            {/* Grand total */}
            {!loading && aggregates.length > 0 && (
              <tr className="bg-slate-50 font-bold text-slate-900">
                <td className="px-5 py-3">Total</td>
                <td className="px-5 py-3 text-right tabular-nums">{totals.bookings.toLocaleString()}</td>
                <td className="px-5 py-3 text-right tabular-nums">{totals.roomNights.toLocaleString()}</td>
                <td className="px-5 py-3 text-right tabular-nums">{formatTaka(totals.netSales)}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

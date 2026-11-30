"use client";

// components/DatePickerPopover.tsx
//
// Calendar button + popover calendar (2026-11-30). Replaces the Room
// Board's hidden <input type="date"> + showPicker(): that input was
// zero-sized and absolutely positioned without a positioned parent, so
// the browser anchored its native picker to wherever the invisible
// input landed — on the dashboard that was the bottom of the board,
// half off-screen.
//
// The popover renders in a portal with fixed positioning measured from
// the trigger button, so the board card's overflow-hidden can't clip it.
// It flips above the button when there is no room below, clamps to the
// viewport, and follows the button on scroll/resize.
//
// Dates are local ISO strings ("YYYY-MM-DD"); parsing is noon-anchored
// (T12:00:00) per the app's date convention.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

type Props = {
  value: string;                      // selected date, ISO
  onChange: (iso: string) => void;
  todayISO: string;                   // pass the same "today" the caller uses
  title?: string;
  buttonClassName?: string;
};

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const POPOVER_W = 304;
const GAP = 8;

// ── Date helpers (local, noon-anchored) ─────────────────────────
function parseISO(iso: string): Date { return new Date(iso + "T12:00:00"); }
function toISO(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function addDays(iso: string, n: number): string {
  const d = parseISO(iso); d.setDate(d.getDate() + n); return toISO(d);
}
function addMonthsClamped(iso: string, n: number): string {
  const d = parseISO(iso);
  const day = d.getDate();
  d.setDate(1); d.setMonth(d.getMonth() + n);
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0, 12).getDate();
  d.setDate(Math.min(day, last));
  return toISO(d);
}
function monthKey(y: number, m: number) { return y * 12 + m; }
/** Same day-of-month as `iso`, moved into month (y, m), clamped to its length. */
function sameDayIn(y: number, m: number, iso: string): string {
  const last = new Date(y, m + 1, 0, 12).getDate();
  return toISO(new Date(y, m, Math.min(parseISO(iso).getDate(), last), 12));
}
function monthLabel(y: number, m: number) {
  return new Date(y, m, 1, 12).toLocaleDateString("en-US", { month: "long", year: "numeric" });
}
function longLabel(iso: string) {
  return parseISO(iso).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}
function shortLabel(iso: string) {
  return parseISO(iso).toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
}
/** 42 ISO dates (6 weeks, Sunday-first) covering the given month. */
function monthGrid(y: number, m: number): string[] {
  const first = new Date(y, m, 1, 12);
  const start = new Date(first); start.setDate(1 - first.getDay());
  return Array.from({ length: 42 }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return toISO(d); });
}

const Chevron = ({ dir }: { dir: "left" | "right" }) => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
    <path d={dir === "left" ? "M15 18l-6-6 6-6" : "M9 18l6-6-6-6"} />
  </svg>
);

const CalendarIcon = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="w-4 h-4">
    <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
    <line x1="16" y1="2" x2="16" y2="6" />
    <line x1="8" y1="2" x2="8" y2="6" />
    <line x1="3" y1="10" x2="21" y2="10" />
  </svg>
);

export default function DatePickerPopover({
  value, onChange, todayISO, title = "Jump to date",
  buttonClassName = "p-1.5 rounded-lg text-slate-400 hover:text-amber-600 hover:bg-amber-50 transition-colors",
}: Props) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);

  // mounted = in the DOM; visible = transitioned in (enter/exit animation)
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: "bottom" | "top" }>({ top: 0, left: 0, placement: "bottom" });

  const [viewY, setViewY] = useState(() => parseISO(value).getFullYear());
  const [viewM, setViewM] = useState(() => parseISO(value).getMonth());
  const [mode, setMode] = useState<"days" | "months">("days");
  const [slide, setSlide] = useState<"left" | "right" | null>(null);
  const [focusISO, setFocusISO] = useState(value);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Keyboard focus follows the roving day only when the user is working in
  // the grid (on open, and while arrowing) — not after header-button clicks.
  const gridFocus = useRef(false);

  // ── open / close ──────────────────────────────────────────────
  const openPicker = useCallback(() => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    const d = parseISO(value);
    setViewY(d.getFullYear()); setViewM(d.getMonth());
    setFocusISO(value); setMode("days"); setSlide(null);
    gridFocus.current = true;
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)));
  }, [value]);

  const closePicker = useCallback((returnFocus = false) => {
    setVisible(false);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => { setMounted(false); closeTimer.current = null; }, 140);
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  // ── positioning: under the button, flip above if needed, clamp to viewport
  const place = useCallback(() => {
    const btn = triggerRef.current; const pop = popRef.current;
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const vw = window.innerWidth; const vh = window.innerHeight;
    const w = Math.min(POPOVER_W, vw - 2 * GAP);
    const h = pop?.offsetHeight ?? 360;
    let placement: "bottom" | "top" = "bottom";
    let top = r.bottom + GAP;
    if (top + h > vh - GAP && r.top - GAP - h >= GAP) { placement = "top"; top = r.top - GAP - h; }
    const left = Math.min(Math.max(r.left + r.width / 2 - w / 2, GAP), vw - w - GAP);
    setPos({ top, left, placement });
  }, []);

  useLayoutEffect(() => { if (mounted) place(); }, [mounted, mode, viewY, viewM, place]);

  useEffect(() => {
    if (!mounted) return;
    let raf = 0;
    const onMove = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(place); };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (popRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      closePicker();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); closePicker(true); } };
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [mounted, place, closePicker]);

  // Move keyboard focus to the focused day whenever it changes (only while open in days mode)
  useEffect(() => {
    if (!visible || mode !== "days" || !gridFocus.current) return;
    const el = gridRef.current?.querySelector<HTMLButtonElement>(`[data-iso="${focusISO}"]`);
    el?.focus({ preventScroll: true });
  }, [visible, mode, focusISO, viewY, viewM]);

  // ── navigation ────────────────────────────────────────────────
  function showMonth(y: number, m: number) {
    const from = monthKey(viewY, viewM); const to = monthKey(y, m);
    if (from === to) return;
    setSlide(to > from ? "right" : "left");
    setViewY(y); setViewM(m);
  }
  function stepMonth(n: number) {
    const d = new Date(viewY, viewM + n, 1, 12);
    showMonth(d.getFullYear(), d.getMonth());
    // keep the roving tab stop inside the visible month
    setFocusISO(sameDayIn(d.getFullYear(), d.getMonth(), focusISO));
  }
  function moveFocus(iso: string) {
    const d = parseISO(iso);
    if (d.getFullYear() !== viewY || d.getMonth() !== viewM) showMonth(d.getFullYear(), d.getMonth());
    setFocusISO(iso);
  }
  function pick(iso: string) {
    onChange(iso);
    closePicker(true);
  }

  function onGridKey(e: React.KeyboardEvent) {
    const k = e.key;
    let next: string | null = null;
    if (k === "ArrowLeft") next = addDays(focusISO, -1);
    else if (k === "ArrowRight") next = addDays(focusISO, 1);
    else if (k === "ArrowUp") next = addDays(focusISO, -7);
    else if (k === "ArrowDown") next = addDays(focusISO, 7);
    else if (k === "Home") next = addDays(focusISO, -parseISO(focusISO).getDay());
    else if (k === "End") next = addDays(focusISO, 6 - parseISO(focusISO).getDay());
    else if (k === "PageUp") next = addMonthsClamped(focusISO, e.shiftKey ? -12 : -1);
    else if (k === "PageDown") next = addMonthsClamped(focusISO, e.shiftKey ? 12 : 1);
    else if (k === "Enter" || k === " ") { e.preventDefault(); pick(focusISO); return; }
    if (next) { e.preventDefault(); gridFocus.current = true; moveFocus(next); }
  }

  const days = monthGrid(viewY, viewM);
  const selected = parseISO(value);

  const popover = mounted ? (
    <div
      ref={popRef}
      role="dialog"
      aria-label="Choose a date"
      style={{
        position: "fixed", top: pos.top, left: pos.left,
        width: `min(${POPOVER_W}px, calc(100vw - ${2 * GAP}px))`,
        transformOrigin: pos.placement === "bottom" ? "top center" : "bottom center",
      }}
      className={`z-40 rounded-xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10 ring-1 ring-black/[0.02]
        transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none
        ${visible ? "opacity-100 scale-100 translate-y-0" : `opacity-0 scale-[0.97] ${pos.placement === "bottom" ? "-translate-y-1" : "translate-y-1"}`}`}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-3 pt-3 pb-2">
        <button
          type="button"
          onClick={() => { gridFocus.current = false; if (mode === "days") stepMonth(-1); else setViewY(y => y - 1); }}
          aria-label={mode === "days" ? "Previous month" : "Previous year"}
          className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors"
        >
          <Chevron dir="left" />
        </button>
        <button
          type="button"
          onClick={() => { gridFocus.current = false; setMode(m => (m === "days" ? "months" : "days")); }}
          aria-label={mode === "days" ? "Choose month and year" : "Back to days"}
          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[13.5px] font-semibold text-slate-800 hover:bg-slate-100 transition-colors"
        >
          {mode === "days" ? monthLabel(viewY, viewM) : viewY}
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
            className={`w-3.5 h-3.5 text-slate-400 transition-transform duration-200 ${mode === "months" ? "rotate-180" : ""}`}>
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => { gridFocus.current = false; if (mode === "days") stepMonth(1); else setViewY(y => y + 1); }}
          aria-label={mode === "days" ? "Next month" : "Next year"}
          className="p-1.5 rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors"
        >
          <Chevron dir="right" />
        </button>
      </div>

      {mode === "days" ? (
        <div className="px-3 overflow-hidden">
          <div className="grid grid-cols-7 mb-1">
            {WEEKDAYS.map(w => (
              <div key={w} className="h-7 flex items-center justify-center text-[11px] font-semibold uppercase tracking-wide text-slate-400">{w}</div>
            ))}
          </div>
          <div
            key={`${viewY}-${viewM}`}
            ref={gridRef}
            role="grid"
            aria-label={monthLabel(viewY, viewM)}
            onKeyDown={onGridKey}
            className={`grid grid-cols-7 gap-y-0.5 ${slide === "right" ? "cal-slide-from-right" : slide === "left" ? "cal-slide-from-left" : ""}`}
          >
            {days.map(iso => {
              const d = parseISO(iso);
              const inMonth = d.getMonth() === viewM;
              const isSel = iso === value;
              const isToday = iso === todayISO;
              const isFocus = iso === focusISO;
              return (
                <button
                  key={iso}
                  type="button"
                  role="gridcell"
                  data-iso={iso}
                  tabIndex={isFocus ? 0 : -1}
                  aria-selected={isSel}
                  aria-current={isToday ? "date" : undefined}
                  aria-label={longLabel(iso) + (isToday ? " (today)" : "")}
                  onClick={() => pick(iso)}
                  onFocus={() => { if (!isFocus) setFocusISO(iso); }}
                  className={`relative mx-auto w-9 h-9 rounded-lg text-[13px] tabular-nums transition-colors duration-100
                    focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:ring-offset-1
                    ${isSel
                      ? "bg-amber-500 text-white font-semibold shadow-sm shadow-amber-500/30 hover:bg-amber-600"
                      : isToday
                        ? "text-amber-700 font-semibold bg-amber-50 hover:bg-amber-100"
                        : inMonth
                          ? "text-slate-700 hover:bg-slate-100"
                          : "text-slate-300 hover:bg-slate-50 hover:text-slate-500"}`}
                >
                  {d.getDate()}
                  {isToday && !isSel && (
                    <span className="absolute bottom-1 left-1/2 -translate-x-1/2 w-1 h-1 rounded-full bg-amber-500" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="px-3 pb-1 grid grid-cols-3 gap-1.5 cal-fade-in">
          {MONTHS_SHORT.map((name, m) => {
            const isSelMonth = selected.getFullYear() === viewY && selected.getMonth() === m;
            const isViewMonth = viewM === m;
            return (
              <button
                key={name}
                type="button"
                onClick={() => { showMonth(viewY, m); setFocusISO(sameDayIn(viewY, m, focusISO)); setMode("days"); }}
                className={`h-11 rounded-lg text-[13px] font-medium transition-colors
                  ${isSelMonth
                    ? "bg-amber-500 text-white shadow-sm shadow-amber-500/30 hover:bg-amber-600"
                    : isViewMonth
                      ? "bg-slate-100 text-slate-800 hover:bg-slate-200"
                      : "text-slate-600 hover:bg-slate-100"}`}
              >
                {name}
              </button>
            );
          })}
        </div>
      )}

      {/* Footer */}
      <div className="mt-2 flex items-center justify-between gap-2 border-t border-slate-100 px-3 py-2.5">
        <span className="text-[11.5px] text-slate-400 truncate">{shortLabel(value)}</span>
        <button
          type="button"
          onClick={() => pick(todayISO)}
          className="shrink-0 px-2.5 py-1 text-[11.5px] font-semibold rounded-full bg-amber-100 text-amber-700 hover:bg-amber-200 transition-colors"
        >
          Today
        </button>
      </div>
    </div>
  ) : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (mounted && visible ? closePicker() : openPicker())}
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        aria-expanded={mounted && visible}
        className={`${buttonClassName} ${mounted && visible ? "text-amber-600 bg-amber-50" : ""}`}
      >
        {CalendarIcon}
      </button>
      {popover && createPortal(popover, document.body)}
    </>
  );
}

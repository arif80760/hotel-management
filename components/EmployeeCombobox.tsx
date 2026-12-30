"use client";

// components/EmployeeCombobox.tsx
//
// Searchable employee combobox for the Booked By field (Employee Sales
// attribution, rev 50 addendum). Replaces the native <select>: a text input
// that opens a filtered dropdown panel.
//
// Follows DatePickerPopover's house conventions: the panel renders in a
// portal with fixed positioning measured from the trigger (the booking
// modal's overflow-y-auto would clip an absolutely-positioned panel), flips
// above when there is no room below, clamps to the viewport, follows the
// trigger on scroll/resize, closes on outside pointerdown, and Escape
// closes with focus returned. One deliberate divergence: z-[60], not z-40 —
// this control lives INSIDE the New Booking modal (z-50), so the panel must
// sit on the over-modal tier or it renders behind the backdrop.
//
// Filtering is client-side (active staff list is <100 rows): name match
// case-insensitively, designation as a bonus ("recep" finds receptionists).
// Selected state shows as a filled value with an inline-SVG clear control
// (never a text glyph — rev 47); clearing and picking another employee is
// the on-behalf flow.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { EmployeeLite } from "@/services/employeesService";

type Props = {
  employees: EmployeeLite[];
  /** Selected employees.id, or "" for unassigned. */
  value: string;
  onChange: (id: string) => void;
};

const GAP = 6;
const PANEL_MAX_H = 264;

export default function EmployeeCombobox({ employees, value, onChange }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listRef  = useRef<HTMLUListElement>(null);

  // mounted = in the DOM; visible = transitioned in (match DatePickerPopover)
  const [mounted, setMounted] = useState(false);
  const [visible, setVisible] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; placement: "bottom" | "top" }>(
    { top: 0, left: 0, width: 0, placement: "bottom" });
  const [query, setQuery]       = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const selected = useMemo(
    () => employees.find(e => e.id === value) ?? null,
    [employees, value],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter(e =>
      e.fullName.toLowerCase().includes(q) ||
      e.designation.toLowerCase().includes(q));
  }, [employees, query]);

  // ── open / close ──────────────────────────────────────────────
  const openPanel = useCallback(() => {
    if (closeTimer.current) { clearTimeout(closeTimer.current); closeTimer.current = null; }
    setQuery("");
    // Start the roving highlight on the current selection, else the top.
    const idx = value ? Math.max(0, employees.findIndex(e => e.id === value)) : 0;
    setActiveIdx(idx);
    setMounted(true);
    requestAnimationFrame(() => requestAnimationFrame(() => setVisible(true)));
  }, [value, employees]);

  const closePanel = useCallback((returnFocus = false) => {
    setVisible(false);
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => { setMounted(false); closeTimer.current = null; }, 140);
    if (returnFocus) inputRef.current?.focus();
  }, []);

  useEffect(() => () => { if (closeTimer.current) clearTimeout(closeTimer.current); }, []);

  // ── positioning: under the input, flip above if needed, clamp ──
  const place = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth; const vh = window.innerHeight;
    const width = Math.min(r.width, vw - 2 * GAP);
    const h = panelRef.current?.offsetHeight ?? PANEL_MAX_H;
    let placement: "bottom" | "top" = "bottom";
    let top = r.bottom + GAP;
    if (top + h > vh - GAP && r.top - GAP - h >= GAP) { placement = "top"; top = r.top - GAP - h; }
    const left = Math.min(Math.max(r.left, GAP), vw - width - GAP);
    setPos({ top, left, width, placement });
  }, []);

  useLayoutEffect(() => { if (mounted) place(); }, [mounted, filtered.length, place]);

  useEffect(() => {
    if (!mounted) return;
    let raf = 0;
    const onMove = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(place); };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (panelRef.current?.contains(t) || inputRef.current?.parentElement?.contains(t)) return;
      closePanel();
    };
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    document.addEventListener("pointerdown", onDown);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
      document.removeEventListener("pointerdown", onDown);
    };
  }, [mounted, place, closePanel]);

  // Keep the active option scrolled into view while arrowing.
  useEffect(() => {
    if (!visible) return;
    listRef.current
      ?.querySelector<HTMLLIElement>(`[data-idx="${activeIdx}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [visible, activeIdx]);

  // Clamp the highlight when the filter shrinks the list.
  useEffect(() => {
    setActiveIdx(i => Math.min(i, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);

  function pick(emp: EmployeeLite) {
    onChange(emp.id);
    setQuery("");
    closePanel(true);
  }

  function clearSelection() {
    onChange("");
    setQuery("");
    if (!mounted) openPanel();
    inputRef.current?.focus();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (!mounted || !visible) {
      if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); openPanel(); }
      return;
    }
    if (e.key === "ArrowDown")      { e.preventDefault(); setActiveIdx(i => Math.min(i + 1, filtered.length - 1)); }
    else if (e.key === "ArrowUp")   { e.preventDefault(); setActiveIdx(i => Math.max(i - 1, 0)); }
    else if (e.key === "Enter")     { e.preventDefault(); const emp = filtered[activeIdx]; if (emp) pick(emp); }
    else if (e.key === "Escape")    { e.preventDefault(); e.stopPropagation(); closePanel(true); }
    else if (e.key === "Tab")       { closePanel(); }
  }

  const isOpen = mounted && visible;

  const panel = mounted ? (
    <div
      ref={panelRef}
      role="listbox"
      aria-label="Choose an employee"
      style={{
        position: "fixed", top: pos.top, left: pos.left, width: pos.width,
        transformOrigin: pos.placement === "bottom" ? "top center" : "bottom center",
      }}
      className={`z-[60] rounded-xl border border-slate-200 bg-white shadow-xl shadow-slate-900/10 ring-1 ring-black/[0.02]
        transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none
        ${visible ? "opacity-100 scale-100 translate-y-0" : `opacity-0 scale-[0.97] ${pos.placement === "bottom" ? "-translate-y-1" : "translate-y-1"}`}`}
    >
      <ul ref={listRef} className="py-1.5 overflow-y-auto" style={{ maxHeight: PANEL_MAX_H }}>
        {filtered.length === 0 && (
          <li className="px-3.5 py-2.5 text-[12.5px] text-slate-400">No employee found</li>
        )}
        {filtered.map((emp, idx) => (
          <li
            key={emp.id}
            data-idx={idx}
            role="option"
            aria-selected={emp.id === value}
            onPointerDown={e => { e.preventDefault(); pick(emp); }}
            onMouseEnter={() => setActiveIdx(idx)}
            className={`px-3.5 py-2 cursor-pointer flex items-baseline justify-between gap-3 transition-colors
              ${idx === activeIdx ? "bg-amber-50" : ""}`}
          >
            <span className={`text-[13px] truncate ${emp.id === value ? "font-semibold text-amber-800" : "font-medium text-slate-800"}`}>
              {emp.fullName}
            </span>
            {emp.designation && (
              <span className="text-[11px] text-slate-400 whitespace-nowrap">{emp.designation}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  ) : null;

  return (
    <div className="relative">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={isOpen}
        aria-autocomplete="list"
        value={isOpen ? query : (selected?.fullName ?? "")}
        placeholder={isOpen ? (selected?.fullName ?? "Search employee…") : "— Unassigned —"}
        onChange={e => { setQuery(e.target.value); setActiveIdx(0); if (!mounted) openPanel(); }}
        onFocus={() => { if (!mounted) openPanel(); }}
        onClick={() => { if (!mounted) openPanel(); }}
        onKeyDown={onKeyDown}
        className={`w-full px-3.5 py-2.5 pr-9 text-[13.5px] rounded-lg border transition
          placeholder:text-slate-300 focus:outline-none focus:ring-2 focus:ring-amber-400 focus:border-transparent
          ${selected && !isOpen
            ? "bg-amber-50/60 border-amber-200 text-amber-900 font-medium"
            : "bg-white border-slate-200 text-slate-800"}`}
      />
      {selected ? (
        // Clear (×) — inline SVG, never a text glyph (rev 47)
        <button
          type="button"
          aria-label="Clear booked-by employee"
          onClick={clearSelection}
          className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-amber-700/70 hover:text-amber-900 hover:bg-amber-100 transition-colors"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" className="w-3.5 h-3.5">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      ) : (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
          className="absolute right-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400 pointer-events-none">
          <path d="M6 9l6 6 6-6" />
        </svg>
      )}
      {panel && createPortal(panel, document.body)}
    </div>
  );
}

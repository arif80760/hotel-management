// lib/paged.ts
//
// THE pagination helper for any Supabase select that can exceed PostgREST's
// silent 1000-row cap (2026-11-03 incident: the P&L's combined Sep–Oct view
// lost the oldest 475 ledger rows — ৳824,074 of September revenue — because
// getTransactions had no pagination; each monthly view sat under the cap and
// looked correct). RULE: no un-paginated select may serve a user-controlled
// or open-ended date range, and every paged query needs a STABLE order —
// end with .order("id") as the tiebreaker or rows can repeat/vanish across
// page boundaries.
//
// Usage:
//   const rows = await paged<Row>((a, b) =>
//     supabase.from("t").select("…").order("x").order("id").range(a, b));

export async function paged<T>(
  build: (fromRow: number, toRow: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
): Promise<T[]> {
  const PAGE = 1000;
  const rows: T[] = [];
  for (let o = 0; ; o += PAGE) {
    const { data, error } = await build(o, o + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) return rows;
  }
}

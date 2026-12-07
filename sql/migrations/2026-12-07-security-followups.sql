-- ─────────────────────────────────────────────────────────────────────────────
-- 2026-12-07 — Security follow-ups. RECORD OF LIVE STATE — applied by Arif
-- in the Supabase SQL editor on 2026-12-07 and catalog-verified the same
-- day. Closes audit findings 2 (defense-in-depth beyond the Dec 6 ACL
-- lockdown), 3, 4 and 7 of the 2026-12-06 security audit.
--
-- 1) Finding 7 — search_path pins on the five unpinned SECURITY DEFINER
--    functions (hijack needed CREATE rights an attacker shouldn't have,
--    but a pin costs nothing):

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'assert_checkout_allowed(uuid)',
    'checkout_booking(uuid, date, numeric, text, uuid, boolean)',
    'checkout_booking_room(uuid, date, numeric, text, uuid, boolean)',
    'disburse_refund(uuid, text, uuid, text)',
    'next_voucher_number()'
  ] LOOP
    EXECUTE format('ALTER FUNCTION public.%s SET search_path = public, pg_temp', f);
  END LOOP;
END $$;
-- Verified live: all five now carry proconfig {search_path=public, pg_temp}.

-- 2) Finding 3 — the nine assistant views were readable by EVERY staff
--    token (authenticated=arwdm grants; DEFINER-behavior views bypass the
--    admin-only RLS on account_transactions). No app page or service
--    queries them (repo-verified; the Dues tab uses getAllBookings +
--    calcTrueDue) — only the assistant layer does, via assistant_ro /
--    assistant_staff_ro over ASSISTANT_DB_URL, which keep their grants:

REVOKE ALL ON
  v_revenue, v_refunds, v_operating_expenses, v_remuneration,
  v_adjustments, v_unclassified_expenses, v_live_bookings,
  v_room_status, v_outstanding_dues
FROM authenticated, anon;
-- Verified live: view ACLs now list only postgres / service_role /
-- assistant_ro (+ assistant_staff_ro on the two staff-tier views).

-- 3) Finding 4 — profiles INSERT role guard. The escalation trigger is
--    BEFORE UPDATE only; the INSERT path now constrains role in the policy
--    itself (role column default is 'staff'):

DROP POLICY "Users can insert own profile" ON public.profiles;
CREATE POLICY "Users can insert own profile" ON public.profiles
  FOR INSERT TO authenticated
  WITH CHECK ((auth.uid() = id) AND ((role IS NULL) OR (role = 'staff'::text)));
-- Verified live: with_check = ((auth.uid() = id) AND ((role IS NULL) OR
-- (role = 'staff'::text))).

-- 4) Finding 2, defense-in-depth — reopen_latest_day_close's gate no longer
--    uses the auth.uid() IS NULL "service context" test (anon also has a
--    null uid; the Dec 6 lockdown already removed anon's EXECUTE, this
--    makes the function safe even if EXECUTE ever returns). SQL editor /
--    direct connections: auth.role() null → exempt; service_role → exempt;
--    anon → blocked; non-admin staff → blocked. v_actor retained — it is
--    written to activity_log.actor_id. Body otherwise byte-identical to
--    the 2026-10-05 version:

CREATE OR REPLACE FUNCTION public.reopen_latest_day_close(p_close_date date, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_latest   date;
  v_restored int;
  v_row      public.day_closes%ROWTYPE;
  v_actor    uuid := auth.uid();
BEGIN
  IF auth.role() = 'anon'
     OR (auth.role() = 'authenticated' AND NOT public.is_admin()) THEN
    RAISE EXCEPTION 'reopen_latest_day_close: only admins can reopen a day.';
  END IF;
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reopen_latest_day_close: a reason is required — it is the record of why the close was undone.';
  END IF;

  SELECT MAX(close_date) INTO v_latest FROM public.day_closes;
  IF v_latest IS NULL THEN
    RAISE EXCEPTION 'reopen_latest_day_close: no day closes exist.';
  END IF;
  IF p_close_date IS DISTINCT FROM v_latest THEN
    RAISE EXCEPTION 'reopen_latest_day_close: only the LATEST close (%) can be reopened — got %. Reopening an older day would break the carry-forward chain.',
      v_latest, p_close_date;
  END IF;

  SELECT * INTO v_row FROM public.day_closes WHERE close_date = p_close_date FOR UPDATE;

  DELETE FROM public.day_closes WHERE close_date = p_close_date;

  UPDATE public.account_transactions
  SET txn_date = carried_forward_from,
      carried_forward_from = NULL,
      note = NULLIF(regexp_replace(note, '( · )?Carried forward — collected .*$', ''), '')
  WHERE carried_forward_from = p_close_date
    AND txn_date = p_close_date + 1
    AND deleted_at IS NULL;
  GET DIAGNOSTICS v_restored = ROW_COUNT;

  INSERT INTO public.activity_log (actor_id, action, entity_type, entity_label, summary, details)
  VALUES (
    v_actor, 'day_reopened', 'day_close', p_close_date::text,
    'Day ' || p_close_date || ' reopened — ' || btrim(p_reason),
    jsonb_build_object(
      'close_date', p_close_date, 'reason', btrim(p_reason), 'restored_rows', v_restored,
      'opening_balance', v_row.opening_balance, 'closing_balance', v_row.closing_balance,
      'originally_closed_at', v_row.closed_at, 'originally_closed_by', v_row.closed_by
    )
  );

  RETURN jsonb_build_object('close_date', p_close_date, 'restored_rows', v_restored);
END;
$function$;

-- 5) account_balances hygiene — the ONE security_invoker=true view
--    (callers hit the admin-only base RLS: staff get zero rows, no leak,
--    and SELECT is load-bearing for the Cashbook/Expense pages staff
--    open). The view is not auto-updatable (JOIN + aggregates), so the
--    write bits were inert — revoked so the ACL says what is true:

REVOKE INSERT, UPDATE, DELETE ON public.account_balances FROM authenticated;
-- Verified live: authenticated=rm (SELECT + maintain only).
-- ─────────────────────────────────────────────────────────────────────────────

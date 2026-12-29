-- 2026-12-29-employee-sales-booked-by.sql
--
-- RECORD OF LIVE STATE — applied by Arif in the Supabase SQL editor on
-- 2026-12-29 (verified same day via pg_attribute / pg_proc /
-- has_function_privilege over ASSISTANT_DB_URL), recorded here afterwards.
-- Never replay blindly: the create_booking_with_rooms body below was fetched
-- live via pg_get_functiondef immediately before the change (paste-first
-- rule, rev 33) and is the authoritative body as of this date only.
--
-- EMPLOYEE SALES REPORT — schema half.
--
-- bookings.booked_by_employee_id is a BUSINESS ATTRIBUTION: which employee
-- gets sales credit for the booking. It is DISTINCT from any created-by /
-- actor record. Nullable because ~2,800 existing bookings predate it — the
-- report shows those as "Unassigned". ON DELETE SET NULL: a deleted employee
-- also lands in Unassigned rather than blocking the delete.
--
-- create_booking_with_rooms gains p_booked_by_employee_id (default NULL),
-- appended LAST so the previously-deployed app (9 named args) kept working
-- the moment this landed — column+RPC first, code deploy after.
--
-- TRAPS honored (all previously recorded):
--   • New parameter = new signature → the old 9-arg signature is DROPPED in
--     the same transaction (trap #4) — two overloads would make PostgREST
--     return 300 on every booking INSERT.
--   • Since the 2026-12-06 lockdown, default privileges grant NOTHING:
--     explicit re-GRANT to authenticated + service_role after CREATE
--     (same recurrence class as 2026-12-16-public-rpc-anon-grants.sql).
--   • Plain CREATE (not OR REPLACE) so a surviving overload fails loud.
--   • Body byte-identical to the live fetch except the new parameter and
--     the booked_by_employee_id column in the bookings INSERT. SECURITY
--     INVOKER and the unpinned search_path are UNCHANGED (deliberate —
--     byte-identical rule; this function is not SECURITY DEFINER).
--
-- Probe (ROLLBACK-wrapped, run 2026-12-29, PASSED): explicit
-- p_booked_by_employee_id stored on the bookings row; omitted param stores
-- NULL. Known side effect: the probe's two RPC calls burned two
-- booking_ref sequence numbers (nextval survives rollback) — harmless.

ALTER TABLE public.bookings
  ADD COLUMN booked_by_employee_id uuid
  REFERENCES public.employees(id) ON DELETE SET NULL;

CREATE INDEX idx_bookings_booked_by_employee
  ON public.bookings (booked_by_employee_id);

-- Old 9-arg signature out first — one overload at all times.
DROP FUNCTION public.create_booking_with_rooms(text, uuid, smallint, jsonb, numeric, numeric, text, uuid, text);

CREATE FUNCTION public.create_booking_with_rooms(p_booking_ref text, p_primary_guest_id uuid, p_total_guests smallint, p_rooms jsonb, p_total_amount numeric, p_initial_payment numeric DEFAULT 0, p_payment_method text DEFAULT NULL::text, p_recorded_by uuid DEFAULT NULL::uuid, p_status text DEFAULT 'confirmed'::text, p_booked_by_employee_id uuid DEFAULT NULL::uuid)
 RETURNS uuid
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_booking_id           UUID;
  v_booking_ref          TEXT;
  v_room                 JSONB;
  v_first_room_id        UUID;
  v_first_check_in       DATE;
  v_first_check_out      DATE;
  v_first_category       TEXT;
  v_booking_status       public.booking_status;
  v_physical_room_status public.room_status;
  v_expected_total       NUMERIC;
BEGIN
  FOR v_room IN SELECT value FROM jsonb_array_elements(p_rooms) LOOP
    IF ((v_room->>'check_out_date')::DATE - (v_room->>'check_in_date')::DATE) < 1 THEN
      RAISE EXCEPTION 'create_booking_with_rooms: check_out_date must be after check_in_date for room % (got % to %).',
        (SELECT room_number FROM public.rooms WHERE id = (v_room->>'room_id')::UUID),
        (v_room->>'check_in_date'), (v_room->>'check_out_date');
    END IF;
  END LOOP;

  SELECT COALESCE(SUM( (r->>'rate')::NUMERIC * ((r->>'check_out_date')::DATE - (r->>'check_in_date')::DATE) ), 0)
  INTO v_expected_total FROM jsonb_array_elements(p_rooms) AS r;

  IF ABS(p_total_amount - v_expected_total) > 0.01 THEN
    RAISE EXCEPTION 'create_booking_with_rooms: total_amount mismatch — provided %, computed % from rooms.',
      p_total_amount, v_expected_total;
  END IF;

  IF p_status NOT IN ('confirmed', 'checked_in') THEN
    RAISE EXCEPTION 'Invalid p_status ''%''. Only ''confirmed'' or ''checked_in'' accepted.', p_status;
  END IF;

  IF p_status = 'checked_in' THEN
    FOR v_room IN SELECT value FROM jsonb_array_elements(p_rooms) LOOP
      IF (v_room->>'check_in_date')::DATE > (now() AT TIME ZONE 'Asia/Dhaka')::date THEN
        RAISE EXCEPTION 'create_booking_with_rooms: cannot create as checked_in — room % check-in % is in the future (today is % in Dhaka). Save as confirmed, or correct the date for a walk-in.',
          (SELECT room_number FROM public.rooms WHERE id = (v_room->>'room_id')::UUID),
          (v_room->>'check_in_date'), (now() AT TIME ZONE 'Asia/Dhaka')::date;
      END IF;
    END LOOP;
  END IF;

  FOR v_room IN SELECT value FROM jsonb_array_elements(p_rooms) LOOP
    IF EXISTS (
      SELECT 1 FROM public.booking_rooms x
      WHERE x.room_id = (v_room->>'room_id')::UUID
        AND x.status IN ('confirmed','checked_in')
        AND daterange(x.check_in_date, COALESCE(x.actual_checkout_date, x.check_out_date), '[)')
         && daterange((v_room->>'check_in_date')::DATE, (v_room->>'check_out_date')::DATE, '[)')
    ) THEN
      RAISE EXCEPTION 'Room % is already booked for % to %',
        (SELECT room_number FROM public.rooms WHERE id = (v_room->>'room_id')::UUID),
        (v_room->>'check_in_date'), (v_room->>'check_out_date');
    END IF;
  END LOOP;

  LOOP
    v_booking_ref := 'BK-' || nextval('public.booking_ref_seq')::TEXT;
    EXIT WHEN NOT EXISTS (SELECT 1 FROM public.bookings WHERE booking_ref = v_booking_ref);
  END LOOP;

  v_booking_status := p_status::public.booking_status;
  v_physical_room_status := CASE p_status
    WHEN 'checked_in' THEN 'occupied'::public.room_status
    ELSE 'reserved'::public.room_status END;

  v_first_room_id   := (p_rooms->0->>'room_id')::UUID;
  v_first_check_in  := (p_rooms->0->>'check_in_date')::DATE;
  v_first_check_out := (p_rooms->0->>'check_out_date')::DATE;
  v_first_category  := (p_rooms->0->>'category');

  INSERT INTO public.bookings (
    booking_ref, primary_guest_id, total_guests, status,
    total_amount, paid_amount, payment_status, confirmed_at, checked_in_at,
    room_id, check_in_date, check_out_date, room_category_at_booking,
    booked_by_employee_id
  ) VALUES (
    v_booking_ref, p_primary_guest_id, p_total_guests, v_booking_status,
    p_total_amount, 0, 'unpaid', NOW(),
    CASE WHEN p_status = 'checked_in' THEN NOW() ELSE NULL END,
    v_first_room_id, v_first_check_in, v_first_check_out, v_first_category,
    p_booked_by_employee_id
  ) RETURNING id INTO v_booking_id;

  FOR v_room IN SELECT value FROM jsonb_array_elements(p_rooms) LOOP
    INSERT INTO public.booking_rooms (
      booking_id, room_id, check_in_date, check_out_date, nights,
      room_category, booking_rate, status, confirmed_at, checked_in_at
    ) VALUES (
      v_booking_id, (v_room->>'room_id')::UUID, (v_room->>'check_in_date')::DATE,
      (v_room->>'check_out_date')::DATE,
      ((v_room->>'check_out_date')::DATE - (v_room->>'check_in_date')::DATE)::SMALLINT,
      (v_room->>'category'), (v_room->>'rate')::NUMERIC, v_booking_status,
      NOW(), CASE WHEN p_status = 'checked_in' THEN NOW() ELSE NULL END
    );
    UPDATE public.rooms SET status = v_physical_room_status, updated_at = NOW()
    WHERE id = (v_room->>'room_id')::UUID;
  END LOOP;

  IF p_initial_payment > 0 AND p_payment_method IS NOT NULL THEN
    INSERT INTO public.payments (booking_id, amount, method, recorded_by)
    VALUES (v_booking_id, p_initial_payment, p_payment_method::public.payment_method, p_recorded_by);
  END IF;

  RETURN v_booking_id;
END;
$function$;

-- Post-lockdown rule (rev 48): a dropped-and-recreated function starts with
-- NO grants — re-grant explicitly, then verify with has_function_privilege.
GRANT EXECUTE ON FUNCTION public.create_booking_with_rooms(text, uuid, smallint, jsonb, numeric, numeric, text, uuid, text, uuid) TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';

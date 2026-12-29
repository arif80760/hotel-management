// app/bookings/page.tsx — thin server wrapper
// Reads the optional ?room= query param (opens the New Booking form for that
// room) and ?q= (initial search text — used by the Employee Sales report's
// drill-down links) and passes them to the interactive client component.

import BookingsClient from "./BookingsClient";

export default async function BookingsPage(props: {
  searchParams: Promise<{ room?: string; q?: string }>;
}) {
  const searchParams = await props.searchParams;
  return (
    <BookingsClient
      initialRoom={searchParams?.room ?? null}
      initialSearch={searchParams?.q ?? null}
    />
  );
}

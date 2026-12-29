// app/reports/employee-sales/page.tsx
// Server wrapper — admins + managers only (gates on can_view_activity_log(),
// the same gate as the Activity Log: admin OR Manager/General Manager
// designation).
import { redirect }                   from "next/navigation";
import { createSupabaseServerClient } from "@/lib/supabaseServer";
import EmployeeSalesClient            from "./EmployeeSalesClient";

export const dynamic = "force-dynamic";

export default async function EmployeeSalesPage() {
  const serverClient = await createSupabaseServerClient();
  const { data: { user } } = await serverClient.auth.getUser();
  if (!user) redirect("/login");
  const { data: canView } = await serverClient.rpc("can_view_activity_log");
  if (canView !== true) redirect("/");
  return <EmployeeSalesClient />;
}

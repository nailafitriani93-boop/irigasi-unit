import { NextResponse } from "next/server";
import { getAuthenticatedAreaScope } from "@/lib/areaAccess";
import { db } from "@/lib/db";
import { ensureEquipmentAuditSchema } from "@/lib/irrigationEquipment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const access = await getAuthenticatedAreaScope();
    if (!access) {
      return NextResponse.json(
        { error: "Autentikasi diperlukan." },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    }

    await ensureEquipmentAuditSchema();
    const result = await db.query(
      `SELECT
         id::text AS id,
         equipment_type AS type,
         code,
         area_name AS area,
         action,
         changed_fields AS "changedFields",
         edited_by AS "editedBy",
         edited_at::text AS "editedAt"
       FROM public.equipment_edit_history
       WHERE $1 = 'PG1' OR area_name = $1
       ORDER BY edited_at DESC, id DESC`,
      [access.areaScope],
    );

    return NextResponse.json(result.rows, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("GET /api/irrigation-equipment/history:", error);
    return NextResponse.json(
      { error: "Gagal memuat riwayat perubahan unit." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

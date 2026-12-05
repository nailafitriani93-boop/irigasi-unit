import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { getAuthenticatedAreaScope } from "@/lib/areaAccess";
import { ensureCalibrationArchiveTable } from "@/lib/calibrationArchive";
import { db } from "@/lib/db";
import {
  ensureMasterDataTable,
  getMasterDataVersions,
  parseEquipmentRecords,
  validateParsedWorkbook,
} from "@/lib/masterData";
import { ensureIrrigationEquipmentSeeded, saveEquipmentRecord } from "@/lib/irrigationEquipment";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_FILE_SIZE = 25 * 1024 * 1024;
const MAX_PARSED_DATA_SIZE = 20 * 1024 * 1024;

async function deleteMasterDataYear(client: PoolClient, year: number) {
  const archiveResult = await client.query<{ reset_year: number }>(
    `SELECT reset_year
     FROM public.irrigation_calibration_year_archives
     WHERE archive_year = $1
     FOR UPDATE`,
    [year],
  );
  const yearsToDelete = Array.from(
    new Set([year, ...archiveResult.rows.map((archive) => archive.reset_year)]),
  );

  await client.query(
    `DELETE FROM public.equipment
     WHERE source_sheet IN ('EngineIrigasi', 'IrigatorIrigasi', 'PipaIrigasi')`,
  );
  await client.query(
    `DELETE FROM public.irrigation_equipment
     WHERE sheet = 'PipaIrigasi'`,
  );

  await client.query(
    `DELETE FROM public.irrigation_calibrations
     WHERE calibration_date >= make_date($1, 1, 1)
       AND calibration_date < make_date($1 + 1, 1, 1)`,
    [year],
  );
  for (const resetYear of yearsToDelete) {
    if (resetYear === year) continue;
    await client.query(
      `DELETE FROM public.irrigation_calibrations
       WHERE calibration_date >= make_date($1, 1, 1)
         AND calibration_date < make_date($1 + 1, 1, 1)`,
      [resetYear],
    );
  }
  await client.query(
    `DELETE FROM public.irrigation_calibration_year_archives
     WHERE archive_year = $1`,
    [year],
  );
  await client.query(
    `UPDATE public.irrigation_calibration_year_archives
     SET reset_applied = FALSE
     WHERE reset_year = $1 AND reset_applied = TRUE`,
    [year],
  );
  await client.query(
    `DELETE FROM public.irrigation_master_data_versions
     WHERE dataset_year = $1`,
    [year],
  );
}

async function deleteArchivedMasterDataYear(client: PoolClient, year: number) {
  const archiveResult = await client.query<{
    archive_year: number;
    reset_year: number;
  }>(
    `SELECT archive_year, reset_year
     FROM public.irrigation_calibration_year_archives
     WHERE archive_year = $1 OR reset_year = $1
     FOR UPDATE`,
    [year],
  );
  const affectedYears = Array.from(
    new Set([
      year,
      ...archiveResult.rows.flatMap((archive) => [
        archive.archive_year,
        archive.reset_year,
      ]),
    ]),
  );

  for (const affectedYear of affectedYears) {
    const activeVersion = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM public.irrigation_master_data_versions
       WHERE dataset_year = $1 AND is_active = TRUE
     ) AS exists`,
      [affectedYear],
    );
    if (!activeVersion.rows[0]?.exists) {
      await client.query(
        `DELETE FROM public.irrigation_calibrations
         WHERE calibration_date >= make_date($1, 1, 1)
           AND calibration_date < make_date($1 + 1, 1, 1)`,
        [affectedYear],
      );
    }
  }

  await client.query(
    `DELETE FROM public.irrigation_calibration_year_archives
     WHERE archive_year = ANY($1::integer[])
        OR reset_year = ANY($1::integer[])`,
    [affectedYears],
  );
  await client.query(
    `DELETE FROM public.irrigation_master_data_versions
     WHERE dataset_year = ANY($1::integer[])
       AND is_active = FALSE`,
    [affectedYears],
  );
}

export async function GET() {
  try {
    const access = await getAuthenticatedAreaScope();
    const versions = await getMasterDataVersions();
    const activeVersion = versions.find((version) => version.is_active);
    let archives: {
      archive_year: number;
      reset_year: number;
      archived_at: string;
      engine_count: number;
      calibration_count: number;
    }[] = [];
    if (access) {
      await ensureCalibrationArchiveTable();
      const archiveResult = await db.query<{
        archive_year: number;
        reset_year: number;
        archived_at: string;
        engine_count: number;
        calibration_count: number;
      }>(
        `SELECT
           archive_year,
           reset_year,
           archived_at::text AS archived_at,
           CASE
             WHEN jsonb_typeof(status_records) = 'array'
               THEN jsonb_array_length(status_records)
             ELSE 0
           END AS engine_count,
           CASE
             WHEN jsonb_typeof(calibration_records) = 'array'
               THEN jsonb_array_length(calibration_records)
             ELSE 0
           END AS calibration_count
         FROM public.irrigation_calibration_year_archives
         ORDER BY archived_at DESC, archive_year DESC`,
      );
      archives = archiveResult.rows;
    }
    return NextResponse.json(
      {
        activeYear: activeVersion?.dataset_year ?? null,
        versions: access ? versions : [],
        archives,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/master-data:", error);
    return NextResponse.json(
      { error: "Gagal mengambil riwayat data master." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: Request) {
  try {
    const access = await getAuthenticatedAreaScope();
    if (!access) {
      return NextResponse.json(
        { error: "Autentikasi diperlukan." },
        { status: 401 },
      );
    }
    if (access.areaScope !== "PG1") {
      return NextResponse.json(
        { error: "Hanya Admin dan pengguna PG1 yang dapat mengunggah data master." },
        { status: 403 },
      );
    }

    const formData = await request.formData();
    const rawYear = formData.get("year");
    const year = typeof rawYear === "string" ? Number(rawYear) : NaN;
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return NextResponse.json(
        { error: "Tahun dataset harus antara 2000 dan 2100." },
        { status: 400 },
      );
    }

    const file = formData.get("file");
    const rawSheets = formData.get("sheets");
    if (!(file instanceof File) || typeof rawSheets !== "string") {
      return NextResponse.json(
        { error: "File Excel dan hasil pembacaan sheet wajib diunggah." },
        { status: 400 },
      );
    }
    if (
      !file.name.toLowerCase().endsWith(".xlsx") ||
      file.size === 0 ||
      file.size > MAX_FILE_SIZE
    ) {
      return NextResponse.json(
        { error: "File harus berformat .xlsx dan berukuran maksimal 25 MB." },
        { status: 400 },
      );
    }
    if (rawSheets.length > MAX_PARSED_DATA_SIZE) {
      return NextResponse.json(
        { error: "Isi workbook terlalu besar untuk diproses." },
        { status: 400 },
      );
    }

    let parsedValue: unknown;
    try {
      parsedValue = JSON.parse(rawSheets);
    } catch {
      return NextResponse.json(
        { error: "Hasil pembacaan workbook tidak valid." },
        { status: 400 },
      );
    }
    const workbook = validateParsedWorkbook(parsedValue);
    if (
      !workbook ||
      !workbook.Summary?.cells.B2 ||
      !workbook.EngineIrigasi ||
      !workbook.IrigatorIrigasi ||
      String(workbook.KalibrasiEngine?.cells.B1 ?? "").trim().toLowerCase() !==
        "engine" ||
      !workbook.PipaIrigasi
    ) {
      return NextResponse.json(
        { error: "Workbook harus memuat sheet Summary, EngineIrigasi, IrigatorIrigasi, KalibrasiEngine (kolom B: Engine), dan PipaIrigasi." },
        { status: 400 },
      );
    }

    let equipmentRecords;
    try {
      equipmentRecords = parseEquipmentRecords(workbook);
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Data aset pada workbook tidak valid.",
        },
        { status: 400 },
      );
    }

    const fileBytes = Buffer.from(await file.arrayBuffer());
    if (fileBytes[0] !== 0x50 || fileBytes[1] !== 0x4b) {
      return NextResponse.json(
        { error: "File yang dipilih bukan workbook .xlsx yang valid." },
        { status: 400 },
      );
    }

    await ensureMasterDataTable();
    await ensureCalibrationArchiveTable();
    await ensureIrrigationEquipmentSeeded();
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [827341924]);
      const activeMaster = await client.query<{ has_active: boolean }>(
        `SELECT EXISTS (
           SELECT 1
           FROM public.irrigation_master_data_versions
           WHERE is_active = TRUE
         ) AS has_active`,
      );
      if (!activeMaster.rows[0]?.has_active) {
        await client.query(
          `DELETE FROM public.irrigation_equipment
           WHERE sheet = 'PipaIrigasi'`,
        );
      }
      const revisionResult = await client.query<{ revision: number }>(
        `SELECT COALESCE(MAX(revision), 0) + 1 AS revision
         FROM public.irrigation_master_data_versions
         WHERE dataset_year = $1`,
        [year],
      );
      const revision = Number(revisionResult.rows[0].revision);

      await client.query(
        `UPDATE public.irrigation_master_data_versions
         SET is_active = FALSE
         WHERE is_active = TRUE`,
      );
      await client.query(
        `INSERT INTO public.irrigation_master_data_versions
         (
           dataset_year,
           revision,
           original_filename,
           uploaded_by,
           is_active,
           workbook_bytes,
           workbook_data
         )
         VALUES ($1, $2, $3, $4, TRUE, $5, $6::jsonb)`,
        [
          year,
          revision,
          file.name.slice(0, 255),
          String(access.session.userId),
          fileBytes,
          JSON.stringify(workbook),
        ],
      );

      await client.query(
        `DELETE FROM public.equipment
         WHERE source_sheet IN ('EngineIrigasi', 'IrigatorIrigasi')`,
      );
      for (const record of equipmentRecords) {
        await saveEquipmentRecord(client, record, "PG1");
      }
      await client.query(
        `UPDATE public.irrigation_calibration_year_archives
         SET reset_applied = FALSE
         WHERE reset_year = $1`,
        [year],
      );

      await client.query("COMMIT");
      return NextResponse.json(
        {
          year,
          revision,
          equipmentCount: equipmentRecords.length,
        },
        { status: 201, headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("POST /api/master-data:", error);
    return NextResponse.json(
      { error: "Gagal menyimpan data master. Periksa file dan koneksi database." },
      { status: 500 },
    );
  }
}

export async function DELETE(request: Request) {
  try {
    const access = await getAuthenticatedAreaScope();
    if (!access) {
      return NextResponse.json(
        { error: "Autentikasi diperlukan." },
        { status: 401 },
      );
    }
    if (access.areaScope !== "PG1") {
      return NextResponse.json(
        { error: "Hanya Admin dan pengguna PG1 yang dapat menghapus data master." },
        { status: 403 },
      );
    }

    const searchParams = new URL(request.url).searchParams;
    const archiveYear = searchParams.get("archiveYear");
    if (archiveYear !== null) {
      if (
        searchParams.has("id") ||
        !/^\d{4}$/.test(archiveYear) ||
        Number(archiveYear) < 2000 ||
        Number(archiveYear) > 2100
      ) {
        return NextResponse.json(
          { error: "Tahun arsip data master tidak valid." },
          { status: 400 },
        );
      }

      await ensureMasterDataTable();
      await ensureCalibrationArchiveTable();
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [827341924]);
        const archiveResult = await client.query(
          `SELECT archive_year
           FROM public.irrigation_calibration_year_archives
           WHERE archive_year = $1
           FOR UPDATE`,
          [Number(archiveYear)],
        );
        if (archiveResult.rowCount !== 1) {
          await client.query("ROLLBACK");
          return NextResponse.json(
            { error: "Arsip data reset tidak ditemukan." },
            { status: 404 },
          );
        }
        await deleteArchivedMasterDataYear(client, Number(archiveYear));
        await client.query("COMMIT");
        return NextResponse.json(
          { deleted: true, archiveYear: Number(archiveYear) },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    }

    const id = searchParams.get("id");
    if (!id || !/^[1-9]\d*$/.test(id)) {
      return NextResponse.json(
        { error: "ID data Master Data tidak valid." },
        { status: 400 },
      );
    }

    await ensureMasterDataTable();
    await ensureCalibrationArchiveTable();
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [827341924]);
      const versionResult = await client.query<{
        dataset_year: number;
        is_active: boolean;
      }>(
        `SELECT dataset_year, is_active
         FROM public.irrigation_master_data_versions
         WHERE id = $1
         FOR UPDATE`,
        [id],
      );
      const version = versionResult.rows[0];
      if (!version) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: "Data Master Data tidak ditemukan." },
          { status: 404 },
        );
      }

      if (version.is_active) {
        await deleteMasterDataYear(client, version.dataset_year);
      } else {
        await deleteArchivedMasterDataYear(client, version.dataset_year);
      }
      await client.query("COMMIT");
      return NextResponse.json(
        { deleted: true, year: version.dataset_year },
        { headers: { "Cache-Control": "no-store" } },
      );
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("DELETE /api/master-data:", error);
    return NextResponse.json(
      { error: "Gagal menghapus data Master Data." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

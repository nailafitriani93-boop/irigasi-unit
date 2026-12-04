import { NextResponse } from "next/server";
import type { PoolClient } from "pg";
import { getAuthenticatedAreaScope } from "@/lib/areaAccess";
import { db } from "@/lib/db";
import {
  ensureCalibrationArchiveTable,
  getCalibrationResetArchiveYear,
} from "@/lib/calibrationArchive";
import {
  getCalibratedEngineCodes,
  getMasterDataSnapshot,
  getMasterDataVersions,
} from "@/lib/masterData";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const calibrationColumns = `
  id::text AS id,
  calibration_date::text AS "calibrationDate",
  engine_code AS "engineCode",
  area,
  irrigator_code AS "irrigatorCode",
  water_source AS "waterSource",
  source_location AS "sourceLocation",
  pipe_count AS "pipeCount",
  engine_irrigator_distance::float8 AS "engineIrrigatorDistance",
  irrigator_gun_distance::float8 AS "irrigatorGunDistance",
  engine_rpm::float8 AS "engineRpm",
  hose_pressure_bar::float8 AS "hosePressureBar",
  nozzle_size_inch::float8 AS "nozzleSizeInch",
  flow_meter AS "flowMeter",
  measurements,
  results,
  fuel_per_hour::float8 AS "fuelPerHour",
  username,
  created_at::text AS "createdAt"
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type CalibrationArchiveStatusRecord = {
  sourceRow: number;
  code: string;
  group: string;
  area: string;
  fields: Record<string, string | undefined>;
  isCalibrated: boolean;
};

function isCalibrationArchiveStatusRecord(
  value: unknown,
): value is CalibrationArchiveStatusRecord {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.sourceRow) &&
    typeof value.code === "string" &&
    typeof value.group === "string" &&
    typeof value.area === "string" &&
    typeof value.isCalibrated === "boolean" &&
    isRecord(value.fields) &&
    Object.values(value.fields).every(
      (field) => field === undefined || typeof field === "string",
    )
  );
}

export async function GET() {
  try {
    const access = await getAuthenticatedAreaScope();
    if (!access) {
      return NextResponse.json({ error: "Autentikasi diperlukan." }, { status: 401 });
    }

    await ensureCalibrationArchiveTable();
    const [archives, masterVersions, calibrationYears] = await Promise.all([
      db.query<{
        archive_year: number;
        reset_year: number;
        reset_applied: boolean;
        calibration_count: number;
      }>(
        `SELECT
           archive_year,
           reset_year,
           reset_applied,
           CASE
             WHEN jsonb_typeof(calibration_records) = 'array'
               THEN jsonb_array_length(calibration_records)
             ELSE 0
           END AS calibration_count
         FROM public.irrigation_calibration_year_archives
         ORDER BY archived_at DESC, archive_year DESC`,
      ),
      getMasterDataVersions(),
      db.query<{ calibration_year: number }>(
        `SELECT DISTINCT EXTRACT(YEAR FROM calibration_date)::integer AS calibration_year
         FROM public.irrigation_calibrations
         ORDER BY calibration_year DESC`,
      ),
    ]);

    const activeMasterYear = masterVersions.find(
      (version) => version.is_active,
    )?.dataset_year ?? null;
    const masterYears = new Set(
      masterVersions.map((version) => version.dataset_year),
    );
    const years = new Set<number>(masterYears);
    const resetYears = new Set<number>();
    const resetAvailableYears = new Set<number>();
    for (const row of calibrationYears.rows) {
      years.add(row.calibration_year);
    }
    for (const row of archives.rows) {
      years.add(row.archive_year);
      if (row.reset_applied) {
        years.add(row.reset_year);
        resetYears.add(row.reset_year);
      }
    }
    if (activeMasterYear !== null) years.add(activeMasterYear);
    const defaultYear =
      years.size > 0 ? Math.max(...years) : null;
    if (defaultYear !== null) resetAvailableYears.add(defaultYear);

    return NextResponse.json(
      {
        currentYear: defaultYear,
        defaultYear,
        years: [...years].sort((a, b) => b - a),
        resetYears: [...resetYears].sort((a, b) => b - a),
        resetAvailableYears: [...resetAvailableYears].sort((a, b) => b - a),
        canReset: access.areaScope === "PG1",
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/irrigation-calibration-archive:", error);
    return NextResponse.json(
      { error: "Gagal memuat daftar tahun arsip kalibrasi." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: Request) {
  let client: PoolClient | null = null;

  try {
    const access = await getAuthenticatedAreaScope();
    if (!access) {
      return NextResponse.json({ error: "Autentikasi diperlukan." }, { status: 401 });
    }
    if (access.areaScope !== "PG1") {
      return NextResponse.json(
        { error: "Hanya pengguna PG1 yang dapat mereset dan mengarsipkan data." },
        { status: 403 },
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Format data reset tidak valid." },
        { status: 400 },
      );
    }
    if (
      !isRecord(body) ||
      typeof body.year !== "number" ||
      !Number.isInteger(body.year) ||
      body.year < 2000 ||
      body.year >= 2100
    ) {
      return NextResponse.json(
        { error: "Tahun reset tidak valid." },
        { status: 400 },
      );
    }

    await ensureCalibrationArchiveTable();
    client = await db.connect();

    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [827341924]);

    const masterData = await getMasterDataSnapshot();
    if (!masterData) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: "Data master aktif tidak ditemukan." },
        { status: 409 },
      );
    }

    const archiveYear = body.year;
    const latestYear = await client.query<{ year: number | null }>(
      `SELECT MAX(year_value)::integer AS year
       FROM (
         SELECT dataset_year AS year_value
         FROM public.irrigation_master_data_versions
         UNION ALL
         SELECT EXTRACT(YEAR FROM calibration_date)::integer
         FROM public.irrigation_calibrations
         UNION ALL
         SELECT archive_year
         FROM public.irrigation_calibration_year_archives
         UNION ALL
         SELECT reset_year
         FROM public.irrigation_calibration_year_archives
         WHERE reset_applied = TRUE
       ) AS available_years`,
    );
    const currentYear =
      latestYear.rows[0]?.year ?? masterData.dataset_year;
    if (archiveYear !== currentYear) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: `Hanya data tahun berjalan ${currentYear} yang dapat direset.` },
        { status: 409 },
      );
    }
    const resetYear = archiveYear + 1;
    if (resetYear > 2100) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: "Tahun master tidak dapat direset ke tahun berikutnya." },
        { status: 400 },
      );
    }

    const existingArchive = await client.query<{
      archive_year: number;
      reset_year: number;
      reset_applied: boolean;
      active_master_was_archived: boolean;
      calibration_records: unknown;
      status_records: unknown;
    }>(
      `SELECT
         archive.archive_year,
         archive.reset_year,
         archive.reset_applied,
         archive.calibration_records,
         archive.status_records,
         EXISTS (
           SELECT 1
           FROM public.irrigation_master_data_versions AS master
           WHERE master.id = $3
             AND master.is_active = TRUE
             AND master.uploaded_at <= archive.archived_at
         ) AS active_master_was_archived
       FROM public.irrigation_calibration_year_archives AS archive
       WHERE archive.archive_year = $1 OR archive.reset_year = $2
       LIMIT 2`,
      [archiveYear, resetYear, masterData.id],
    );
    const previousArchive = existingArchive.rows.find(
      (archive) =>
        archive.archive_year === archiveYear &&
        archive.reset_year === resetYear,
    );
    if (
      existingArchive.rows.some(
        (archive) =>
          archive.archive_year !== archiveYear ||
          archive.reset_year !== resetYear,
      )
    ) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: `Tahun reset ${resetYear} sudah digunakan oleh arsip lain.` },
        { status: 409 },
      );
    }

    let statusRecords: CalibrationArchiveStatusRecord[] = [];

    const calibrationRecords = await client.query(
      `SELECT ${calibrationColumns}
       FROM public.irrigation_calibrations
       WHERE calibration_date >= make_date($1, 1, 1)
         AND calibration_date < make_date($1 + 1, 1, 1)
       ORDER BY calibration_date DESC, id DESC`,
      [archiveYear],
    );
    const yearMasterData = await getMasterDataSnapshot(archiveYear);
    const resetSourceArchiveYear = yearMasterData
      ? null
      : await getCalibrationResetArchiveYear(archiveYear);
    const isResetTarget = resetSourceArchiveYear !== null;
    const statusMasterData =
      yearMasterData ??
      (resetSourceArchiveYear !== null
        ? await getMasterDataSnapshot(resetSourceArchiveYear)
        : archiveYear === masterData.dataset_year
          ? masterData
          : null);
    const isActiveMasterYear = archiveYear === masterData.dataset_year;
    const previousCalibrationRecords = previousArchive
      ? previousArchive.calibration_records
      : [];
    if (!Array.isArray(previousCalibrationRecords)) {
      throw new Error(`Arsip kalibrasi tahun ${archiveYear} tidak valid.`);
    }
    const calibrationRecordsById = new Map<
      string,
      Record<string, unknown>
    >();
    for (const record of previousCalibrationRecords) {
      if (!isRecord(record) || typeof record.id !== "string") {
        throw new Error(`Arsip kalibrasi tahun ${archiveYear} tidak valid.`);
      }
      calibrationRecordsById.set(record.id, record);
    }
    calibrationRecords.rows.forEach((record) => {
      calibrationRecordsById.set(String(record.id), record);
    });
    let archivedStatusRecords: CalibrationArchiveStatusRecord[] | null = null;
    if (previousArchive) {
      if (
        !Array.isArray(previousArchive.status_records) ||
        !previousArchive.status_records.every(isCalibrationArchiveStatusRecord)
      ) {
        throw new Error(`Arsip status kalibrasi tahun ${archiveYear} tidak valid.`);
      }
      archivedStatusRecords = previousArchive.status_records;
    }
    const allCalibrationRecords = [...calibrationRecordsById.values()].sort(
      (first, second) =>
        String(second.calibrationDate).localeCompare(
          String(first.calibrationDate),
        ) ||
        String(second.createdAt ?? "").localeCompare(
          String(first.createdAt ?? ""),
        ),
    );

    if (previousArchive) {
      if (!archivedStatusRecords) {
        throw new Error(`Arsip status kalibrasi tahun ${archiveYear} tidak valid.`);
      }
      statusRecords = archivedStatusRecords;
    } else {
      const calibratedCodes =
        statusMasterData && !isResetTarget
          ? getCalibratedEngineCodes(statusMasterData.workbook_data)
          : null;
      const engines = await client.query<{
        source_row: number;
        code: string;
        group_name: string;
        engine_type: string | null;
        area: string | null;
        calibration_status: string | null;
      }>(
        `SELECT
           source_row,
           code,
           subtype AS group_name,
           source_fields->>'Tipe Engine' AS engine_type,
           area_name AS area,
           source_fields->>'Kalibrasi' AS calibration_status
         FROM public.equipment
         WHERE source_sheet = 'EngineIrigasi'
           AND equipment_type = 'Engine'
         ORDER BY source_row`,
      );

      const latestCalibrationByEngine = new Map<
        string,
        { calibrationDate: string; fuelPerHour: number | null }
      >();
      for (const record of allCalibrationRecords) {
        if (
          typeof record.engineCode !== "string" ||
          typeof record.calibrationDate !== "string"
        ) {
          continue;
        }
        const engineCode = record.engineCode.trim().toUpperCase();
        if (!latestCalibrationByEngine.has(engineCode)) {
          latestCalibrationByEngine.set(engineCode, {
            calibrationDate: record.calibrationDate,
            fuelPerHour:
              typeof record.fuelPerHour === "number"
                ? record.fuelPerHour
                : null,
          });
        }
      }

      statusRecords = engines.rows.map((engine) => {
        const engineCode = engine.code.trim().toUpperCase();
        const calibration = latestCalibrationByEngine.get(engineCode);
        return {
          sourceRow: engine.source_row,
          code: engine.code,
          group: engine.group_name || engine.code.slice(0, 3),
          area: engine.area ?? "",
          fields: {
            ...(engine.engine_type
              ? { "Tipe Engine": engine.engine_type }
              : {}),
            ...(calibration
              ? {
                  "Tanggal Kalibrasi": calibration.calibrationDate,
                  ...(calibration.fuelPerHour !== null
                    ? {
                        "Solar /Jam (L)": String(
                          calibration.fuelPerHour,
                        ),
                      }
                    : {}),
                }
              : {}),
          },
          isCalibrated:
            latestCalibrationByEngine.has(engineCode) ||
            (!isResetTarget &&
              ((isActiveMasterYear &&
                engine.calibration_status?.trim().toLowerCase() === "sudah") ||
                Boolean(calibratedCodes?.has(engineCode)))),
        };
      });
    }

    if (allCalibrationRecords.length === 0 && statusRecords.length === 0) {
      await client.query("ROLLBACK");
      return NextResponse.json(
        { error: `Tidak ada data kalibrasi tahun ${archiveYear} untuk direset.` },
        { status: 409 },
      );
    }

    await client.query(
      `UPDATE public.irrigation_calibration_year_archives
       SET reset_applied = FALSE
       WHERE reset_year = $1 AND reset_applied = TRUE`,
      [archiveYear],
    );

    if (previousArchive) {
      await client.query(
        `UPDATE public.irrigation_calibration_year_archives
         SET reset_applied = TRUE,
             status_records = $2::jsonb,
             calibration_records = $3::jsonb,
             archived_by = $4,
             archived_at = NOW()
         WHERE archive_year = $1`,
        [
          archiveYear,
          JSON.stringify(statusRecords),
          JSON.stringify(allCalibrationRecords),
          String(access.session.userId),
        ],
      );
    } else {
      await client.query(
        `INSERT INTO public.irrigation_calibration_year_archives (
           archive_year,
           reset_year,
           status_records,
           calibration_records,
           archived_by
         )
         VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)`,
        [
          archiveYear,
          resetYear,
          JSON.stringify(statusRecords),
          JSON.stringify(allCalibrationRecords),
          String(access.session.userId),
        ],
      );
    }

    await client.query(
      `DELETE FROM public.irrigation_calibrations
       WHERE calibration_date >= make_date($1, 1, 1)
         AND calibration_date < make_date($1 + 1, 1, 1)`,
      [archiveYear],
    );

    await client.query("COMMIT");
    return NextResponse.json(
      { archiveYear, resetYear },
      {
        status: previousArchive ? 200 : 201,
        headers: { "Cache-Control": "no-store" },
      },
    );
  } catch (error) {
    if (client) {
      await client.query("ROLLBACK").catch((rollbackError: unknown) => {
        console.error("POST /api/irrigation-calibration-archive rollback:", rollbackError);
      });
    }
    console.error("POST /api/irrigation-calibration-archive:", error);
    return NextResponse.json(
      { error: "Gagal mengarsipkan dan mereset data kalibrasi." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  } finally {
    client?.release();
  }
}

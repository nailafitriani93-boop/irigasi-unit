import { NextResponse } from "next/server";
import { getAuthenticatedAreaScope, isAreaScope } from "@/lib/areaAccess";
import { db } from "@/lib/db";
import {
  ensureCalibrationArchiveTable,
  getCalibrationArchive,
  getLatestAppliedCalibrationResetYear,
} from "@/lib/calibrationArchive";
import {
  getCalibratedEngineCodes,
  getMasterDataSnapshot,
} from "@/lib/masterData";
import {
  calculateCalibrationResults,
  type CalibrationInput,
  type CalibrationMeasurement,
} from "@/lib/irrigationCalibration";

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

function requiredText(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function requiredNumber(value: unknown, min = 0) {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim()
        ? Number(value)
        : Number.NaN;

  return Number.isFinite(parsed) && parsed >= min ? parsed : null;
}

function isValidDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseMeasurements(value: unknown): CalibrationMeasurement[] | null {
  if (!Array.isArray(value) || value.length !== 3) return null;

  const parsed: CalibrationMeasurement[] = [];

  for (const item of value) {
    if (!isRecord(item)) return null;

    const values = [
      item.start,
      item.end,
      item.timeSeconds,
      item.travelSecondsPerMeter,
    ];
    const numbers: number[] = [];

    for (const entry of values) {
      if (entry === null || entry === "" || entry === undefined) {
        return null;
      }

      const parsedNumber = requiredNumber(entry);
      if (parsedNumber === null) return null;
      numbers.push(parsedNumber);
    }

    const [start, end, timeSeconds, travelSecondsPerMeter] = numbers;
    if (timeSeconds <= 0 || travelSecondsPerMeter <= 0) return null;
    if (end < start) return null;

    parsed.push({ start, end, timeSeconds, travelSecondsPerMeter });
  }

  return parsed;
}

function parseCalibration(value: unknown): CalibrationInput | null {
  if (!isRecord(value)) return null;

  const calibrationDate = requiredText(value.calibrationDate);
  const engineCode = requiredText(value.engineCode);
  const irrigatorCode = requiredText(value.irrigatorCode);
  const sourceLocation = requiredText(value.sourceLocation);
  const pipeCount = requiredNumber(value.pipeCount, 1);
  const engineIrrigatorDistance = requiredNumber(value.engineIrrigatorDistance);
  const irrigatorGunDistance = requiredNumber(value.irrigatorGunDistance);
  const engineRpm = requiredNumber(value.engineRpm, 1);
  const hosePressureBar = requiredNumber(value.hosePressureBar);
  const nozzleSizeInch = requiredNumber(value.nozzleSizeInch, 0.01);
  const fuelPerHour = requiredNumber(value.fuelPerHour);
  const flowMeter = requiredText(value.flowMeter);
  const measurements = parseMeasurements(value.measurements);

  if (
    !calibrationDate ||
    !isValidDate(calibrationDate) ||
    !engineCode ||
    !irrigatorCode ||
    !sourceLocation ||
    pipeCount === null ||
    !Number.isInteger(pipeCount) ||
    engineIrrigatorDistance === null ||
    irrigatorGunDistance === null ||
    engineRpm === null ||
    hosePressureBar === null ||
    nozzleSizeInch === null ||
    fuelPerHour === null ||
    !flowMeter ||
    !["B,X1", "B,X10"].includes(flowMeter) ||
    !measurements
  ) {
    return null;
  }

  return {
    calibrationDate,
    engineCode,
    area: "",
    irrigatorCode,
    waterSource: "",
    sourceLocation,
    pipeCount,
    engineIrrigatorDistance,
    irrigatorGunDistance,
    engineRpm,
    hosePressureBar,
    nozzleSizeInch,
    flowMeter,
    measurements,
    fuelPerHour,
  };
}

export async function GET(request: Request) {
  try {
    const access = await getAuthenticatedAreaScope();

    if (!access) {
      return NextResponse.json({ error: "Autentikasi diperlukan." }, { status: 401 });
    }

    await ensureCalibrationArchiveTable();

    const rawYear = new URL(request.url).searchParams.get("year");
    if (rawYear !== null) {
      const year = Number(rawYear);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        return NextResponse.json({ error: "Tahun kalibrasi tidak valid." }, { status: 400 });
      }

      const archive = await getCalibrationArchive(year);
      if (archive) {
        if (!Array.isArray(archive.calibration_records)) {
          throw new Error(`Arsip kalibrasi tahun ${year} tidak valid.`);
        }
        const archivedRecords = archive.calibration_records.filter(
          (record) =>
            isRecord(record) &&
            (access.areaScope === "PG1" || record.area === access.areaScope),
        );
        const liveRecords = await db.query<Record<string, unknown>>(
          `SELECT ${calibrationColumns}
           FROM public.irrigation_calibrations
           WHERE ($1 = 'PG1' OR area = $1)
             AND calibration_date >= make_date($2, 1, 1)
             AND calibration_date < make_date($2 + 1, 1, 1)
           ORDER BY calibration_date DESC, id DESC`,
          [access.areaScope, year],
        );
        const recordsById = new Map<string, Record<string, unknown>>();
        archivedRecords.forEach((record, index) => {
          recordsById.set(
            typeof record.id === "string" ? record.id : `archive-${index}`,
            record,
          );
        });
        liveRecords.rows.forEach((record) => {
          recordsById.set(String(record.id), record);
        });
        const records = [...recordsById.values()].sort(
          (first, second) =>
            String(second.calibrationDate).localeCompare(
              String(first.calibrationDate),
            ) ||
            String(second.createdAt ?? "").localeCompare(
              String(first.createdAt ?? ""),
            ),
        );
        return NextResponse.json(records, {
          headers: { "Cache-Control": "no-store" },
        });
      }

      const result = await db.query(
        `SELECT ${calibrationColumns}
         FROM public.irrigation_calibrations
         WHERE ($1 = 'PG1' OR area = $1)
           AND calibration_date >= make_date($2, 1, 1)
           AND calibration_date < make_date($2 + 1, 1, 1)
         ORDER BY calibration_date DESC, id DESC`,
        [access.areaScope, year],
      );
      return NextResponse.json(result.rows, {
        headers: { "Cache-Control": "no-store" },
      });
    }

    const result = await db.query(
      `SELECT ${calibrationColumns}
       FROM public.irrigation_calibrations
       WHERE ($1 = 'PG1' OR area = $1)
       ORDER BY calibration_date DESC, id DESC`,
      [access.areaScope],
    );

    return NextResponse.json(result.rows, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error) {
    console.error("GET /api/irrigation-calibration:", error);

    return NextResponse.json(
      { error: "Gagal memuat riwayat kalibrasi. Pastikan skema kalibrasi sudah diterapkan." },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  try {
    const access = await getAuthenticatedAreaScope();

    if (!access) {
      return NextResponse.json({ error: "Autentikasi diperlukan." }, { status: 401 });
    }

    await ensureCalibrationArchiveTable();

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Format JSON tidak valid." }, { status: 400 });
    }

    const input = parseCalibration(body);
    if (!input) {
      return NextResponse.json({ error: "Data kalibrasi tidak lengkap atau tidak valid." }, { status: 400 });
    }

    const normalizedEngineCode = input.engineCode.trim().toUpperCase();
    const engineResult = await db.query<{
      engine_code: string;
      area_name: string | null;
      source_fields: Record<string, string | undefined> | null;
    }>(
      `SELECT code AS engine_code, area_name, source_fields
       FROM public.equipment
       WHERE source_sheet = 'EngineIrigasi'
         AND UPPER(BTRIM(code)) = $1
         AND ($2 = 'PG1' OR area_name = $2)
       LIMIT 1`,
      [normalizedEngineCode, access.areaScope],
    );
    const engine = engineResult.rows[0];
    if (!engine?.area_name || !isAreaScope(engine.area_name) || engine.area_name === "PG1") {
      return NextResponse.json({ error: "Engine tidak ditemukan dalam cakupan area akun." }, { status: 404 });
    }

    const engineCode = engine.engine_code.trim();
    const masterData = await getMasterDataSnapshot();
    const latestYear = await db.query<{ year: number | null }>(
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
      latestYear.rows[0]?.year ?? masterData?.dataset_year ?? null;
    const calibrationYear = Number(input.calibrationDate.slice(0, 4));
    if (currentYear === null || calibrationYear !== currentYear) {
      return NextResponse.json(
        {
          error:
            currentYear === null
              ? "Tahun data aktif tidak ditemukan."
              : `Kalibrasi hanya dapat ditambahkan untuk tahun aktif ${currentYear}.`,
        },
        { status: 409 },
      );
    }

    const activeResetYear = masterData
      ? await getLatestAppliedCalibrationResetYear()
      : null;
    const calibrationResetApplied =
      activeResetYear === calibrationYear;
    const masterCalibratedCodes =
      masterData && !calibrationResetApplied
        ? getCalibratedEngineCodes(masterData.workbook_data)
        : null;
    if (
      (!calibrationResetApplied &&
        engine.source_fields?.["Kalibrasi"]?.trim().toLowerCase() === "sudah") ||
      masterCalibratedCodes?.has(normalizedEngineCode)
    ) {
      return NextResponse.json(
        { error: `Engine ${input.engineCode} sudah dikalibrasi dan tidak dapat dikalibrasi lagi.` },
        { status: 409 },
      );
    }

    const irrigatorResult = await db.query<{ irrigator_code: string }>(
      `SELECT code AS irrigator_code
       FROM public.equipment
       WHERE source_sheet = 'IrigatorIrigasi'
         AND UPPER(BTRIM(code)) = $1
         AND area_name = $2
         AND ($3 = 'PG1' OR area_name = $3)
       LIMIT 1`,
      [
        input.irrigatorCode.trim().toUpperCase(),
        engine.area_name,
        access.areaScope,
      ],
    );
    if (!irrigatorResult.rowCount) {
      return NextResponse.json(
        { error: "Irigator tidak ditemukan pada area engine yang dipilih." },
        { status: 404 },
      );
    }
    const irrigatorCode = irrigatorResult.rows[0].irrigator_code.trim();

    const source = engine.source_fields?.["Sumber Air"]?.trim();
    if (!source || !["Deep Well", "Reservoir"].includes(source)) {
      return NextResponse.json({ error: "Sumber air engine tidak valid." }, { status: 400 });
    }

    const results = calculateCalibrationResults(input);
    if (!results) {
      return NextResponse.json({ error: "Masukkan minimal satu pengukuran kalibrasi lengkap." }, { status: 400 });
    }

    const client = await db.connect();

    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT pg_advisory_xact_lock(827341923, hashtext(upper(trim($1))))",
        [normalizedEngineCode],
      );
      const previousCalibration = await client.query<{ calibrated: boolean }>(
        `SELECT
           EXISTS (
             SELECT 1
             FROM public.irrigation_calibrations
             WHERE UPPER(BTRIM(engine_code)) = $1
               AND (
                 $2::boolean = FALSE
                 OR (
                   calibration_date >= make_date($3::integer, 1, 1)
                   AND calibration_date < make_date($3::integer + 1, 1, 1)
                 )
               )
           ) AS calibrated`,
        [
          normalizedEngineCode,
          calibrationResetApplied,
          Number(input.calibrationDate.slice(0, 4)),
        ],
      );
      if (previousCalibration.rows[0]?.calibrated) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: `Engine ${input.engineCode} sudah dikalibrasi dan tidak dapat dikalibrasi lagi.` },
          { status: 409 },
        );
      }

      const lockedEngine = await client.query<{
        calibration_status: string | null;
      }>(
        `SELECT source_fields->>'Kalibrasi' AS calibration_status
         FROM public.equipment
         WHERE source_sheet = 'EngineIrigasi'
           AND UPPER(BTRIM(code)) = $1
           AND area_name = $2
         FOR UPDATE`,
        [normalizedEngineCode, engine.area_name],
      );
      if (
        !calibrationResetApplied &&
        lockedEngine.rows[0]?.calibration_status?.trim().toLowerCase() ===
        "sudah"
      ) {
        await client.query("ROLLBACK");
        return NextResponse.json(
          { error: "Unit ini sudah dikalibrasi, jadi tidak bisa dikalibrasi lagi." },
          { status: 409 },
        );
      }

      const saved = await client.query(
        `INSERT INTO public.irrigation_calibrations (
           calibration_date, engine_code, area, irrigator_code, water_source,
           source_location, pipe_count, engine_irrigator_distance,
           irrigator_gun_distance, engine_rpm, hose_pressure_bar,
           nozzle_size_inch, flow_meter, measurements, results, fuel_per_hour,
           username
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
           $14::jsonb, $15::jsonb, $16, $17
         )
         RETURNING ${calibrationColumns}`,
        [
          input.calibrationDate,
          engineCode,
          engine.area_name,
          irrigatorCode,
          source,
          input.sourceLocation,
          input.pipeCount,
          input.engineIrrigatorDistance,
          input.irrigatorGunDistance,
          input.engineRpm,
          input.hosePressureBar,
          input.nozzleSizeInch,
          input.flowMeter,
          JSON.stringify(input.measurements),
          JSON.stringify(results),
          input.fuelPerHour,
          access.session.username,
        ],
      );

      const equipmentUpdate = await client.query(
        `UPDATE public.equipment
         SET source_fields = jsonb_set(
           COALESCE(source_fields, '{}'::jsonb),
           '{Kalibrasi}',
           to_jsonb('Sudah'::text),
           true
         ),
         updated_at = NOW()
         WHERE source_sheet = 'EngineIrigasi'
           AND UPPER(BTRIM(code)) = $1
           AND area_name = $2`,
        [normalizedEngineCode, engine.area_name],
      );
      if (!equipmentUpdate.rowCount) {
        throw new Error("Engine tidak ditemukan saat memperbarui status kalibrasi.");
      }

      await client.query("COMMIT");
      return NextResponse.json(saved.rows[0], { status: 201 });
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("POST /api/irrigation-calibration:", error);

    return NextResponse.json(
      { error: "Gagal menyimpan data kalibrasi." },
      { status: 500 },
    );
  }
}

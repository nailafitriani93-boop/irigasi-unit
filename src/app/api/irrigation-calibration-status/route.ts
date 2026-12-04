import { NextResponse } from "next/server";
import { getAuthenticatedAreaScope } from "@/lib/areaAccess";
import { db } from "@/lib/db";
import {
  ensureCalibrationArchiveTable,
  getCalibrationArchive,
  getCalibrationResetArchiveYear,
  getJakartaCalendarYear,
  getLatestAppliedCalibrationResetYear,
} from "@/lib/calibrationArchive";
import {
  equipmentRecordsFromSnapshot,
  getCalibratedEngineCodes,
  getMasterDataSnapshot,
} from "@/lib/masterData";
import type { ParsedExcelWorkbook } from "@/data/xlsxLite";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCalibrationStatusRecord(
  value: unknown,
): value is CalibrationStatusRecord {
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

type CalibrationStatusRecord = {
  sourceRow: number;
  code: string;
  group: string;
  area: string;
  fields: Record<string, string | undefined>;
  isCalibrated: boolean;
};

function excelDateValue(value: string | undefined) {
  const dateValue = value?.trim();
  if (!dateValue) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) return dateValue;

  const serial = Number(dateValue);
  if (!Number.isFinite(serial) || serial <= 0) return "";
  const date = new Date(Date.UTC(1899, 11, 30) + Math.floor(serial) * 86_400_000);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString().slice(0, 10);
}

function getCalibrationMasterDetails(workbook: ParsedExcelWorkbook) {
  const detailsByEngine = new Map<
    string,
    { date: string; fuelPerHour: string }
  >();

  for (const row of workbook.KalibrasiEngine?.rows ?? []) {
    const engineCode = row.values.Engine?.trim().toUpperCase();
    if (!engineCode) continue;

    const date = excelDateValue(row.values["Tanggal Kalibrasi"]);
    const fuelPerHour = row.values["Solar /Jam (L)"]?.trim() ?? "";
    const current = detailsByEngine.get(engineCode);
    if (!current || date >= current.date) {
      detailsByEngine.set(engineCode, { date, fuelPerHour });
    }
  }

  return detailsByEngine;
}

function calibrationFields(
  detailsByEngine: ReturnType<typeof getCalibrationMasterDetails>,
  engineCode: string,
) {
  const details = detailsByEngine.get(engineCode.trim().toUpperCase());
  return {
    ...(details?.date ? { "Tanggal Kalibrasi": details.date } : {}),
    ...(details?.fuelPerHour
      ? { "Solar /Jam (L)": details.fuelPerHour }
      : {}),
  };
}

async function getCalibrationDetailsForYear(
  year: number,
  createdAfter?: string,
) {
  const result = await db.query<{
    engineCode: string;
    calibrationDate: string;
    fuelPerHour: number | null;
  }>(
    `SELECT DISTINCT ON (UPPER(TRIM(engine_code)))
       UPPER(TRIM(engine_code)) AS "engineCode",
       calibration_date::text AS "calibrationDate",
       fuel_per_hour::float8 AS "fuelPerHour"
     FROM public.irrigation_calibrations
     WHERE calibration_date >= make_date($1, 1, 1)
       AND calibration_date < make_date($1 + 1, 1, 1)
       AND ($2::timestamptz IS NULL OR created_at > $2::timestamptz)
     ORDER BY UPPER(TRIM(engine_code)), calibration_date DESC, id DESC`,
    [year, createdAfter ?? null],
  );

  const detailsByEngine = new Map<
    string,
    { date: string; fuelPerHour: string }
  >();
  const calibratedEngineCodes = new Set<string>();

  for (const row of result.rows) {
    const engineCode = row.engineCode.trim().toUpperCase();
    calibratedEngineCodes.add(engineCode);
    detailsByEngine.set(engineCode, {
      date: row.calibrationDate,
      fuelPerHour:
        row.fuelPerHour === null ? "" : String(row.fuelPerHour),
    });
  }

  return { detailsByEngine, calibratedEngineCodes };
}

export async function GET(request: Request) {
  try {
    const access = await getAuthenticatedAreaScope();

    if (!access) {
      return NextResponse.json(
        { error: "Autentikasi diperlukan." },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      );
    }

    const searchParams = new URL(request.url).searchParams;
    const includeAllAreas = searchParams.get("includeAllAreas") === "true";
    const canViewArea = (area: string) =>
      includeAllAreas ||
      access.areaScope === "PG1" ||
      area === access.areaScope;
    const rawYear = searchParams.get("year");
    let requestedYear: number | undefined;
    if (rawYear !== null) {
      requestedYear = Number(rawYear);
      if (
        !Number.isInteger(requestedYear) ||
        requestedYear < 2000 ||
        requestedYear > 2100
      ) {
        return NextResponse.json(
          { error: "Tahun kalibrasi tidak valid." },
          { status: 400, headers: { "Cache-Control": "no-store" } },
        );
      }
    }

    if (requestedYear !== undefined) {
      await ensureCalibrationArchiveTable();
      const resetArchiveYear =
        await getCalibrationResetArchiveYear(requestedYear);
      if (resetArchiveYear !== null) {
        const resetArchive = await getCalibrationArchive(resetArchiveYear);
        if (
          !resetArchive ||
          !Array.isArray(resetArchive.status_records) ||
          !resetArchive.status_records.every(isCalibrationStatusRecord)
        ) {
          throw new Error(
            `Arsip status kalibrasi tahun ${resetArchiveYear} tidak valid.`,
          );
        }
        const resetStatusRecords = new Map<
          string,
          CalibrationStatusRecord
        >();
        const activeEngines = await db.query<{
          source_row: number;
          code: string;
          group_name: string;
          engine_type: string | null;
          area: string | null;
        }>(
          `SELECT
             source_row,
             code,
             subtype AS group_name,
             source_fields->>'Tipe Engine' AS engine_type,
             area_name AS area
           FROM public.equipment
           WHERE source_sheet = 'EngineIrigasi'
             AND equipment_type = 'Engine'
           ORDER BY source_row`,
        );
        for (const engine of activeEngines.rows) {
          resetStatusRecords.set(engine.code.trim().toUpperCase(), {
            sourceRow: engine.source_row,
            code: engine.code,
            group: engine.group_name || engine.code.slice(0, 3),
            area: engine.area ?? "",
            fields: engine.engine_type
              ? { "Tipe Engine": engine.engine_type }
              : {},
            isCalibrated: false,
          });
        }
        const dbDetails = await getCalibrationDetailsForYear(
          requestedYear,
          resetArchive.archived_at,
        );
        return NextResponse.json(
          [...resetStatusRecords.values()]
            .filter(
              (record) => canViewArea(record.area),
            )
            .map((record) => {
              const normalizedCode = record.code.trim().toUpperCase();
              const isCalibrated =
                dbDetails.calibratedEngineCodes.has(normalizedCode);

              return {
                ...record,
                fields: {
                  ...record.fields,
                  Kalibrasi: isCalibrated ? "Sudah" : "Belum",
                  ...calibrationFields(dbDetails.detailsByEngine, record.code),
                },
                isCalibrated,
              };
            }),
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      if (requestedYear === getJakartaCalendarYear()) {
        const currentYearArchive = await getCalibrationArchive(requestedYear);
        if (
          currentYearArchive &&
          (!Array.isArray(currentYearArchive.status_records) ||
            !currentYearArchive.status_records.every(
              (record) =>
                isRecord(record) &&
                Number.isSafeInteger(record.sourceRow) &&
                typeof record.code === "string" &&
                typeof record.group === "string" &&
                typeof record.area === "string" &&
                typeof record.isCalibrated === "boolean" &&
                isRecord(record.fields) &&
                Object.values(record.fields).every(
                  (field) =>
                    field === undefined || typeof field === "string",
                ),
            ))
        ) {
          throw new Error(
            `Arsip status kalibrasi tahun ${requestedYear} tidak valid.`,
          );
        }

        const activeMasterData = await getMasterDataSnapshot();
        const latestResetYear = activeMasterData
          ? await getLatestAppliedCalibrationResetYear()
          : null;
        const calibrationResetApplied =
          activeMasterData?.dataset_year === requestedYear &&
          latestResetYear === requestedYear;
        const workbookDetails =
          activeMasterData && !calibrationResetApplied
            ? getCalibrationMasterDetails(activeMasterData.workbook_data)
            : new Map<string, { date: string; fuelPerHour: string }>();
        const dbDetails = await getCalibrationDetailsForYear(requestedYear);
        const detailsByEngine = new Map(workbookDetails);
        for (const [engineCode, details] of dbDetails.detailsByEngine) {
          detailsByEngine.set(engineCode, details);
        }
        const engineResult = await db.query<{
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
        const calibratedCodes = await db.query<{ engine_code: string }>(
          `SELECT DISTINCT engine_code
           FROM public.irrigation_calibrations
           WHERE calibration_date >= make_date($1, 1, 1)
             AND calibration_date < make_date($1 + 1, 1, 1)`,
          [requestedYear],
        );
        const calibratedEngineCodes = new Set(
          calibratedCodes.rows.map((row) =>
            row.engine_code.trim().toUpperCase(),
          ),
        );
        const workbookCalibratedCodes =
          activeMasterData && !calibrationResetApplied
            ? getCalibratedEngineCodes(activeMasterData.workbook_data)
            : null;
        const currentRecords = new Map<
          string,
          {
            sourceRow: number;
            code: string;
            group: string;
            area: string;
            fields: Record<string, string | undefined>;
            isCalibrated: boolean;
          }
        >();

        const archivedStatusRecords =
          !calibrationResetApplied &&
          Array.isArray(currentYearArchive?.status_records)
            ? currentYearArchive.status_records
            : [];
        for (const archivedRecord of archivedStatusRecords) {
          if (!isRecord(archivedRecord)) continue;
          const code = String(archivedRecord.code);
          currentRecords.set(code.trim().toUpperCase(), {
            sourceRow: Number(archivedRecord.sourceRow),
            code,
            group: String(archivedRecord.group),
            area: String(archivedRecord.area),
            fields: {
              ...(isRecord(archivedRecord.fields)
                ? (archivedRecord.fields as Record<
                    string,
                    string | undefined
                  >)
                : {}),
              ...calibrationFields(detailsByEngine, code),
            },
            isCalibrated: archivedRecord.isCalibrated === true,
          });
        }

        engineResult.rows
          .filter(
            (engine) =>
              canViewArea(engine.area ?? "") &&
              (!currentYearArchive ||
                currentRecords.has(engine.code.trim().toUpperCase())),
          )
          .forEach((engine) => {
            const normalizedCode = engine.code.trim().toUpperCase();
            const inputStatus =
              engine.calibration_status?.trim().toLowerCase();
            const archivedRecord = currentRecords.get(normalizedCode);
            currentRecords.set(normalizedCode, {
              sourceRow: engine.source_row,
              code: engine.code,
              group: engine.group_name || engine.code.slice(0, 3),
              area: engine.area ?? "",
              fields: {
                ...(archivedRecord?.fields ?? {}),
                ...(engine.engine_type
                  ? { "Tipe Engine": engine.engine_type }
                  : {}),
                ...calibrationFields(detailsByEngine, engine.code),
              },
              isCalibrated:
                !calibrationResetApplied &&
                (inputStatus === "sudah" ||
                  calibratedEngineCodes.has(normalizedCode) ||
                  Boolean(workbookCalibratedCodes?.has(normalizedCode)) ||
                  (archivedRecord?.area === (engine.area ?? "") &&
                    archivedRecord.isCalibrated)),
            });
          });

        return NextResponse.json(
          [...currentRecords.values()].filter(
            (record) => canViewArea(record.area),
          ),
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      const archive = await getCalibrationArchive(requestedYear);
      if (archive) {
        if (!Array.isArray(archive.status_records)) {
          throw new Error(`Arsip status kalibrasi tahun ${requestedYear} tidak valid.`);
        }
        const yearMasterData = await getMasterDataSnapshot(requestedYear);
        const engineMasterData =
          yearMasterData ?? (await getMasterDataSnapshot());
        const detailsByEngine = yearMasterData
          ? getCalibrationMasterDetails(yearMasterData.workbook_data)
          : new Map<string, { date: string; fuelPerHour: string }>();
        const calibratedEngineCodes = new Set<string>();
        if (Array.isArray(archive.calibration_records)) {
          for (const record of archive.calibration_records) {
            if (!isRecord(record) || typeof record.engineCode !== "string") continue;
            const engineCode = record.engineCode.trim().toUpperCase();
            if (!engineCode) continue;
            calibratedEngineCodes.add(engineCode);
            const calibrationDate =
              typeof record.calibrationDate === "string"
                ? record.calibrationDate
                : "";
            const fuelPerHour =
              typeof record.fuelPerHour === "number"
                ? String(record.fuelPerHour)
                : "";
            const current = detailsByEngine.get(engineCode);
            if (!current || !current.date || calibrationDate >= current.date) {
              detailsByEngine.set(engineCode, {
                date: calibrationDate,
                fuelPerHour,
              });
            }
          }
        }
        const statusRecordsByEngine = new Map<
          string,
          CalibrationStatusRecord
        >();
        if (engineMasterData) {
          for (const record of equipmentRecordsFromSnapshot(
            engineMasterData,
            "PG1",
          )) {
            if (record.sheet !== "EngineIrigasi" || record.type !== "Engine") {
              continue;
            }
            statusRecordsByEngine.set(record.code.trim().toUpperCase(), {
              sourceRow: record.row,
              code: record.code,
              group: record.group,
              area: record.area,
              fields: { ...record.fields },
              isCalibrated:
                record.fields.Kalibrasi?.trim().toLowerCase() === "sudah",
            });
          }
        }
        for (const record of archive.status_records) {
          if (!isCalibrationStatusRecord(record)) continue;
          statusRecordsByEngine.set(
            record.code.trim().toUpperCase(),
            record,
          );
        }
        return NextResponse.json(
          [...statusRecordsByEngine.values()]
            .filter(
              (record) => canViewArea(record.area),
            )
            .map((record) => {
              const engineCode = record.code.trim().toUpperCase();
              const isCalibrated =
                record.isCalibrated ||
                calibratedEngineCodes.has(engineCode);
              return {
                ...record,
                fields: {
                  ...record.fields,
                  ...calibrationFields(detailsByEngine, engineCode),
                  Kalibrasi: isCalibrated ? "Sudah" : "Belum",
                },
                isCalibrated,
              };
            }),
          { headers: { "Cache-Control": "no-store" } },
        );
      }

      const yearMasterData = await getMasterDataSnapshot(requestedYear);
      const statusMasterData =
        yearMasterData ?? (await getMasterDataSnapshot());
      if (!statusMasterData) {
        return NextResponse.json([], {
          headers: { "Cache-Control": "no-store" },
        });
      }
      const workbookDetails = getCalibrationMasterDetails(
        statusMasterData.workbook_data,
      );
      const dbDetails = await getCalibrationDetailsForYear(requestedYear);
      const detailsByEngine = new Map(workbookDetails);
      for (const [engineCode, details] of dbDetails.detailsByEngine) {
        detailsByEngine.set(engineCode, details);
      }
      const workbookCalibratedCodes = yearMasterData
        ? getCalibratedEngineCodes(yearMasterData.workbook_data)
        : null;
      return NextResponse.json(
        equipmentRecordsFromSnapshot(statusMasterData, "PG1")
          .filter(
            (record) =>
              record.sheet === "EngineIrigasi" &&
              record.type === "Engine" &&
              canViewArea(record.area),
          )
          .map((record) => ({
            sourceRow: record.row,
            code: record.code,
            group: record.group,
            area: record.area,
            fields: {
              ...record.fields,
              ...calibrationFields(detailsByEngine, record.code),
              Kalibrasi:
                dbDetails.calibratedEngineCodes.has(
                  record.code.trim().toUpperCase(),
                ) ||
                Boolean(
                  workbookCalibratedCodes?.has(
                    record.code.trim().toUpperCase(),
                  ),
                )
                  ? "Sudah"
                  : "Belum",
            },
            isCalibrated:
              dbDetails.calibratedEngineCodes.has(
                record.code.trim().toUpperCase(),
              ) ||
              Boolean(
                workbookCalibratedCodes?.has(
                  record.code.trim().toUpperCase(),
                ),
              ),
          })),
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    const activeMasterData = await getMasterDataSnapshot();
    if (!activeMasterData) {
      return NextResponse.json([], {
        headers: { "Cache-Control": "no-store" },
      });
    }
    const latestResetYear =
      await getLatestAppliedCalibrationResetYear();
    const calibrationResetApplied =
      latestResetYear === activeMasterData.dataset_year;
    const workbookDetails = calibrationResetApplied
      ? new Map<string, { date: string; fuelPerHour: string }>()
      : getCalibrationMasterDetails(activeMasterData.workbook_data);
    const dbDetails = await getCalibrationDetailsForYear(
      activeMasterData.dataset_year,
    );
    const detailsByEngine = new Map(workbookDetails);
    for (const [engineCode, details] of dbDetails.detailsByEngine) {
      detailsByEngine.set(engineCode, details);
    }

    const engineResult = await db.query<{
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

    const workbookCalibratedCodes = calibrationResetApplied
      ? null
      : getCalibratedEngineCodes(activeMasterData.workbook_data);
    const currentRecords = engineResult.rows.map((engine) => {
      const inputStatus = engine.calibration_status?.trim().toLowerCase();
      const normalizedCode = engine.code.trim().toUpperCase();
      return {
        sourceRow: engine.source_row,
        code: engine.code,
        group: engine.group_name || engine.code.slice(0, 3),
        area: engine.area ?? "",
        fields: {
          ...(engine.engine_type ? { "Tipe Engine": engine.engine_type } : {}),
          ...calibrationFields(detailsByEngine, engine.code),
        },
        isCalibrated:
          inputStatus === "sudah" ||
          dbDetails.calibratedEngineCodes.has(normalizedCode) ||
          Boolean(workbookCalibratedCodes?.has(normalizedCode)),
      };
    });

    return NextResponse.json(
      currentRecords
        .filter(
          (record) => canViewArea(record.area),
        ),
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("GET /api/irrigation-calibration-status:", error);

    return NextResponse.json(
      { error: "Gagal memuat status kalibrasi engine." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

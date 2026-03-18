import { factories } from "@strapi/strapi";
import ExcelJS from "exceljs";

export default factories.createCoreController(
  "api::utm-combination.utm-combination" as any,
  ({ strapi }) => ({
    /**
     * GET /api/utm-combinations/export
     * Exports all UTM combinations to an Excel file.
     *
     * Columns layout:
     *  LEFT  → one column per detected input field (utm-source-fields)
     *           value | "not_set" | "*" (wildcard match)
     *  RIGHT → one column per custom output field (custom-utm-fields)
     *           mapped value | "" (not reconciled)
     */
    async exportExcel(ctx) {
      // ── 1. Resolve tenant (single-tenant mode for now) ──────────────────
      const tenants = await strapi.entityService.findMany(
        "api::tenant.tenant" as any,
        { limit: 1 } as any
      );
      if (!tenants || (tenants as any[]).length === 0) {
        return ctx.badRequest("No hay tenant configurado.");
      }
      const tenantId = (tenants as any[])[0].id;

      // ── 2. Fetch all combinations (with mapping rule populated) ──────────
      const combinations = (await strapi.entityService.findMany(
        "api::utm-combination.utm-combination" as any,
        {
          filters: { tenant: tenantId },
          populate: { mappingRule: true },
          limit: -1,
        } as any
      )) as any[];

      // ── 3. Fetch input columns (utm-source-fields) ───────────────────────
      const sourceFields = (await strapi.entityService.findMany(
        "api::utm-source-field.utm-source-field" as any,
        {
          filters: { tenant: tenantId },
          sort: { name: "asc" },
          limit: -1,
        } as any
      )) as any[];

      // Build ordered list of input column keys.
      // Always include all keys that appear across combinations (union).
      const inputKeySet = new Set<string>(sourceFields.map((f: any) => f.name));
      for (const combo of combinations) {
        const fields = (combo.fields as Record<string, string>) || {};
        Object.keys(fields).forEach((k) => inputKeySet.add(k));
      }
      const inputKeys = Array.from(inputKeySet).sort();

      // ── 4. Fetch output columns (custom-utm-fields) ──────────────────────
      const customFields = (await strapi.entityService.findMany(
        "api::custom-utm-field.custom-utm-field" as any,
        {
          filters: { tenant: tenantId },
          sort: { sortOrder: "asc" },
          limit: -1,
        } as any
      )) as any[];

      // ── 5. Build the workbook ────────────────────────────────────────────
      const workbook = new ExcelJS.Workbook();
      workbook.creator = "UTM Plugin";
      workbook.created = new Date();

      const sheet = workbook.addWorksheet("Combinaciones UTM");

      // ── 5a. Define columns ───────────────────────────────────────────────
      const INPUT_BG  = "FFD6EAF8"; // light blue
      const OUTPUT_BG = "FFD5F5E3"; // light green
      const HEADER_INPUT_BG  = "FF2E86C1";
      const HEADER_OUTPUT_BG = "FF1E8449";
      const HEADER_FONT_COLOR = "FFFFFFFF";

      const columns: Partial<ExcelJS.Column>[] = [
        { header: "#", key: "__id", width: 8 },
        { header: "Estado", key: "__status", width: 14 },
        { header: "Match", key: "__matchType", width: 10 },
        { header: "Visto", key: "__lastSeen", width: 20 },
        { header: "Conteo", key: "__count", width: 10 },
      ];

      for (const key of inputKeys) {
        columns.push({ header: key, key: `in_${key}`, width: 22 });
      }

      for (const field of customFields) {
        columns.push({
          header: field.displayName || field.name,
          key: `out_${field.name}`,
          width: 22,
        });
      }

      sheet.columns = columns;

      // ── 5b. Style header row ─────────────────────────────────────────────
      const headerRow = sheet.getRow(1);
      headerRow.eachCell((cell, colNumber) => {
        const colKey = columns[colNumber - 1]?.key || "";
        const isInput  = colKey.startsWith("in_");
        const isOutput = colKey.startsWith("out_");

        cell.font = { bold: true, color: { argb: HEADER_FONT_COLOR } };
        cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };

        if (isInput) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_INPUT_BG } };
        } else if (isOutput) {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_OUTPUT_BG } };
        } else {
          cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF555555" } };
          cell.font = { bold: true, color: { argb: HEADER_FONT_COLOR } };
        }
      });
      headerRow.height = 32;

      // ── 5c. Add data rows ────────────────────────────────────────────────
      for (const combo of combinations) {
        const fields      = (combo.fields        as Record<string, string>) || {};
        const outputVals  = (combo.outputValues  as Record<string, string>) || {};
        const rule        = combo.mappingRule as any | null;
        const ruleInput   = rule ? ((rule.inputCombination as Record<string, string>) || {}) : {};
        const isMapped    = !!rule;
        const isWildcard  = combo.matchType === "wildcard";

        const rowData: Record<string, any> = {
          __id:        combo.id,
          __status:    isMapped ? "Conciliada" : "Sin mapear",
          __matchType: isWildcard ? "wildcard" : (isMapped ? "exact" : "-"),
          __lastSeen:  combo.lastSeen
            ? new Date(combo.lastSeen).toLocaleString("es-MX")
            : "",
          __count:     combo.count ?? 0,
        };

        // Input columns
        for (const key of inputKeys) {
          let value: string;
          if (isWildcard && ruleInput[key] === "*") {
            // The rule matched this field as a wildcard → show *
            value = "*";
          } else if (fields[key] !== undefined && fields[key] !== null) {
            value = String(fields[key]);
          } else {
            value = "not_set";
          }
          rowData[`in_${key}`] = value;
        }

        // Output columns
        for (const field of customFields) {
          rowData[`out_${field.name}`] = isMapped
            ? (outputVals[field.name] ?? "")
            : "";
        }

        const dataRow = sheet.addRow(rowData);

        // Style data cells
        dataRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
          const colKey = columns[colNumber - 1]?.key || "";
          cell.alignment = { vertical: "middle" };

          if (colKey.startsWith("in_")) {
            cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: INPUT_BG } };
            if (cell.value === "*") {
              cell.font = { bold: true, color: { argb: "FF1F618D" } };
            } else if (cell.value === "not_set") {
              cell.font = { italic: true, color: { argb: "FF888888" } };
            }
          } else if (colKey.startsWith("out_")) {
            if (isMapped) {
              cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: OUTPUT_BG } };
            }
          }
        });
      }

      // ── 5d. Freeze header row & auto-filter ──────────────────────────────
      sheet.views = [{ state: "frozen", xSplit: 0, ySplit: 1 }];
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to:   { row: 1, column: columns.length },
      };

      // ── 6. Stream the file to the response ───────────────────────────────
      const fileName = `utm-combinaciones-${new Date().toISOString().slice(0, 10)}.xlsx`;

      ctx.set("Content-Type",        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      ctx.set("Content-Disposition", `attachment; filename="${fileName}"`);

      const buffer = await workbook.xlsx.writeBuffer();
      ctx.body = buffer;
    },
    /**
     * POST /api/utm-combinations/:id/execute
     * Phase 1: Collect matching GHL contacts, create a "queued" execution.
     * Returns execution immediately, processes in background.
     */
    async execute(ctx) {
      const { id } = ctx.params;
      const combinationId = Number(id);

      if (!combinationId || isNaN(combinationId)) {
        return ctx.badRequest("ID de combinación inválido.");
      }

      // Get tenant — for now use the first tenant (single-tenant mode)
      const tenants = await strapi.entityService.findMany(
        "api::tenant.tenant" as any,
        { limit: 1 } as any
      );
      if (!tenants || (tenants as any[]).length === 0) {
        return ctx.badRequest("No hay tenant configurado.");
      }
      const tenantId = (tenants as any[])[0].id;

      try {
        const ghlService = (strapi as any).service("api::contact.ghl");

        // Create execution immediately in "pending" status
        const execution = await ghlService.createExecution({
          executionType: "bulk_push",
          description: "Ejecución iniciada...",
          executedBy: "admin@utmplugin.com",
          affectedCount: 0,
          successCount: 0,
          failCount: 0,
          skippedCount: 0,
          status: "pending",
          tenant: tenantId,
        });

        const executionId = (execution as any).id;

        // Fire-and-forget: entire process runs in background
        setImmediate(async () => {
          try {
            await ghlService.runPushInBackground(
              executionId,
              combinationId,
              tenantId
            );
          } catch (err: any) {
            strapi.log.error(
              `[Execute] Background error for combination ${combinationId}:`,
              err.message || err
            );
            try {
              await ghlService.updateExecution(executionId, {
                status: "failed",
                description: `Error: ${err.message || String(err)}`,
              });
            } catch (_) {}
          }
        });

        // Return execution ID immediately
        return ctx.send({
          data: {
            executionId,
            status: "pending",
          },
        });
      } catch (err: any) {
        strapi.log.error(
          `[Execute] Error ejecutando combinación ${combinationId}:`,
          err.message || err
        );
        return ctx.badRequest(
          err.message || "Error al ejecutar la combinación."
        );
      }
    },
  })
);

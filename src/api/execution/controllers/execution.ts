import { factories } from '@strapi/strapi';

export default factories.createCoreController(
  'api::execution.execution' as any,
  ({ strapi }) => ({
    /**
     * POST /api/executions/execute-rules
     *
     * Bulk-execute multiple mapping rules.
     * Creates an execution in "pending" status, returns immediately,
     * and processes everything in background (fetch GHL contacts → match → push).
     *
     * Body: { ruleIds: string[] }
     */
    async executeRules(ctx) {
      const { ruleIds } = ctx.request.body as { ruleIds?: string[] };

      if (!ruleIds || !Array.isArray(ruleIds) || ruleIds.length === 0) {
        return ctx.badRequest("Debes enviar al menos un ruleId.");
      }

      // Get tenant (single-tenant mode)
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
          description: "Ejecución masiva iniciada...",
          executedBy: "admin@utmplugin.com",
          ruleName: `Ejecución masiva: ${ruleIds.length} reglas`,
          affectedCount: 0,
          successCount: 0,
          failCount: 0,
          skippedCount: 0,
          status: "pending",
          tenant: tenantId,
        });

        const executionId = (execution as any).id;
        const numericRuleIds = ruleIds.map(Number);

        // Fire-and-forget: entire process runs in background
        setImmediate(async () => {
          try {
            await ghlService.runExecuteRulesInBackground(
              executionId,
              numericRuleIds,
              tenantId
            );
          } catch (err: any) {
            strapi.log.error(
              `[ExecuteRules] Background error:`,
              err.message || err
            );
            try {
              const logger = (strapi as any).service("api::log.logger");
              await logger?.error("execution.executeRules", "Background execution failed", {
                executionId,
                ruleIds: numericRuleIds,
                tenantId,
              }, err);
            } catch (_) {}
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
        strapi.log.error(`[ExecuteRules] Error:`, err.message || err);
        try {
          const logger = (strapi as any).service("api::log.logger");
          await logger?.error("execution.executeRules", "Failed to start execution", {
            ruleIds,
            tenantId,
          }, err);
        } catch (_) {}
        return ctx.internalServerError(
          err.message || "Error al iniciar la ejecución masiva."
        );
      }
    },
  })
);

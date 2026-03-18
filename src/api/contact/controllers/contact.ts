import { factories } from "@strapi/strapi";

export default factories.createCoreController(
  "api::contact.contact" as any,
  ({ strapi }) => ({
    /**
     * POST /api/contacts/ingest-ghl
     * Body: { ghlContactId: string }
     *
     * Fire-and-forget: returns 200 immediately, processes in background.
     * This prevents timeouts and saturation when many contacts arrive at once.
     */
    async ingestGhl(ctx) {
      const { ghlContactId } = ctx.request.body as any;

      if (!ghlContactId || typeof ghlContactId !== "string") {
        return ctx.badRequest(
          "ghlContactId es obligatorio y debe ser un string."
        );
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

      // ── Fire-and-forget: enqueue processing, respond immediately ──
      setImmediate(async () => {
        try {
          await (strapi as any)
            .service("api::contact.ghl")
            .ingestFromGhl(ghlContactId, tenantId);
          strapi.log.info(
            `[GHL Ingest] Contacto ${ghlContactId} procesado correctamente.`
          );
        } catch (err: any) {
          strapi.log.error(
            `[GHL Ingest] Error procesando contacto ${ghlContactId}:`,
            err.message || err
          );
          try {
            const logger = (strapi as any).service("api::log.logger");
            await logger?.error("contact.ingest", "Ingestion failed", {
              ghlContactId,
              tenantId,
            }, err);
          } catch (_) {}
        }
      });

      // Return 200 immediately
      return ctx.send({ received: true, ghlContactId });
    },

    /**
     * POST /api/contacts/sync-ghl
     * Creates execution in "pending" status and returns immediately.
     * Background process handles everything: fetching + processing.
     */
    async syncGhl(ctx) {
      // Get tenant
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
          executionType: "sync",
          description: "Sincronización iniciada...",
          executedBy: "admin@utmplugin.com",
          ruleName: "Sincronización de combinaciones desde GHL",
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
            await ghlService.runSyncInBackground(executionId, tenantId);
          } catch (err: any) {
            strapi.log.error(
              `[GHL Sync] Background error:`,
              err.message || err
            );
            try {
              const logger = (strapi as any).service("api::log.logger");
              await logger?.error("contact.syncGhl", "Sync background failed", {
                executionId,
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
        strapi.log.error(`[GHL Sync] Error:`, err.message || err);
        return ctx.internalServerError(
          err.message || "Error durante la sincronización."
        );
      }
    },
  })
);

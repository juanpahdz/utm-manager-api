/**
 * Structured Logger Service
 *
 * Reusable logging utility that persists logs to the `log` content type.
 * Every log is also forwarded to Strapi's built-in console logger.
 *
 * Usage from any service/controller:
 *
 *   const logger = (strapi as any).service("api::log.logger");
 *
 *   // Simple log
 *   await logger.info("ghl.sync", "Sync started", { executionId: 42 });
 *
 *   // Error with automatic stack capture
 *   await logger.error("ghl.push", "GHL API failed", { contactId: "abc" }, error);
 *
 *   // Scoped logger — pre-fills source + meta for an entire operation
 *   const log = logger.scoped("ghl.executeRules", { executionId: 42, tenantId: 1 });
 *   await log.info("Starting bulk execution");
 *   await log.warn("Contact without attribution", { contactGhlId: "xyz" });
 *   await log.error("GHL PUT failed", { contactGhlId: "xyz" }, error);
 */

type LogLevel = "debug" | "info" | "warn" | "error";

interface ScopedLogger {
  debug(message: string, extraMeta?: Record<string, any>): Promise<void>;
  info(message: string, extraMeta?: Record<string, any>): Promise<void>;
  warn(message: string, extraMeta?: Record<string, any>): Promise<void>;
  error(
    message: string,
    extraMeta?: Record<string, any>,
    err?: Error | unknown
  ): Promise<void>;
}

export default {
  // ─────────────────────────────────────────────────────────
  // Core: write a single log entry
  // ─────────────────────────────────────────────────────────

  /**
   * Persist a log to the database AND forward to Strapi's console logger.
   *
   * @param level    - debug | info | warn | error
   * @param source   - dot-notation identifier, e.g. "ghl.sync", "execution.executeRules"
   * @param message  - human-readable description
   * @param meta     - arbitrary JSON context (IDs, counts, payloads…)
   * @param err      - optional Error object (stack is extracted automatically)
   * @param tenantId - optional tenant ID for row-level filtering
   */
  async write(
    level: LogLevel,
    source: string,
    message: string,
    meta?: Record<string, any>,
    err?: Error | unknown,
    tenantId?: number
  ): Promise<void> {
    // 1. Always forward to console (non-blocking, never fails)
    const tag = `[${source}]`;
    const consoleLine = meta
      ? `${tag} ${message} ${JSON.stringify(meta)}`
      : `${tag} ${message}`;

    try {
      switch (level) {
        case "debug":
          strapi.log.debug(consoleLine);
          break;
        case "info":
          strapi.log.info(consoleLine);
          break;
        case "warn":
          strapi.log.warn(consoleLine);
          break;
        case "error":
          strapi.log.error(consoleLine);
          break;
      }
    } catch (_) {
      // Console logging should never break the app
    }

    // 2. Persist to database (fire-and-forget in a safe wrapper)
    try {
      const stack =
        err instanceof Error ? err.stack : err ? String(err) : undefined;

      // Merge error message into meta if present
      const enrichedMeta = err
        ? {
            ...meta,
            errorMessage: err instanceof Error ? err.message : String(err),
          }
        : meta;

      await strapi.entityService.create("api::log.log" as any, {
        data: {
          level,
          source,
          message,
          meta: enrichedMeta || null,
          stack: stack || null,
          duration: null,
          timestamp: new Date().toISOString(),
          tenant: tenantId || null,
        },
      } as any);
    } catch (dbErr: any) {
      // If DB write fails, at least we have the console line above
      strapi.log.error(
        `[logger] Failed to persist log: ${dbErr.message || dbErr}`
      );
    }
  },

  // ─────────────────────────────────────────────────────────
  // Convenience methods
  // ─────────────────────────────────────────────────────────

  async debug(
    source: string,
    message: string,
    meta?: Record<string, any>,
    tenantId?: number
  ) {
    return this.write("debug", source, message, meta, undefined, tenantId);
  },

  async info(
    source: string,
    message: string,
    meta?: Record<string, any>,
    tenantId?: number
  ) {
    return this.write("info", source, message, meta, undefined, tenantId);
  },

  async warn(
    source: string,
    message: string,
    meta?: Record<string, any>,
    tenantId?: number
  ) {
    return this.write("warn", source, message, meta, undefined, tenantId);
  },

  async error(
    source: string,
    message: string,
    meta?: Record<string, any>,
    err?: Error | unknown,
    tenantId?: number
  ) {
    return this.write("error", source, message, meta, err, tenantId);
  },

  // ─────────────────────────────────────────────────────────
  // Scoped logger: pre-fill source + base meta
  // ─────────────────────────────────────────────────────────

  /**
   * Create a scoped logger that pre-fills `source` and base `meta` fields.
   * Great for operations that span many steps (sync, execute, etc.).
   *
   * @param source   - e.g. "ghl.executeRules"
   * @param baseMeta - e.g. { executionId: 42, tenantId: 1 }
   * @returns        - object with debug/info/warn/error that auto-merge meta
   */
  scoped(
    source: string,
    baseMeta: Record<string, any> = {}
  ): ScopedLogger {
    const tenantId = baseMeta.tenantId as number | undefined;
    const self = this;

    return {
      async debug(message: string, extraMeta?: Record<string, any>) {
        await self.write(
          "debug",
          source,
          message,
          { ...baseMeta, ...extraMeta },
          undefined,
          tenantId
        );
      },
      async info(message: string, extraMeta?: Record<string, any>) {
        await self.write(
          "info",
          source,
          message,
          { ...baseMeta, ...extraMeta },
          undefined,
          tenantId
        );
      },
      async warn(message: string, extraMeta?: Record<string, any>) {
        await self.write(
          "warn",
          source,
          message,
          { ...baseMeta, ...extraMeta },
          undefined,
          tenantId
        );
      },
      async error(
        message: string,
        extraMeta?: Record<string, any>,
        err?: Error | unknown
      ) {
        await self.write(
          "error",
          source,
          message,
          { ...baseMeta, ...extraMeta },
          err,
          tenantId
        );
      },
    };
  },

  // ─────────────────────────────────────────────────────────
  // Timed operation helper
  // ─────────────────────────────────────────────────────────

  /**
   * Run an async function and log its duration + result.
   *
   * @param source   - log source tag
   * @param message  - description of the operation
   * @param meta     - base metadata
   * @param fn       - the async function to time
   * @returns        - whatever fn returns
   */
  async timed<T>(
    source: string,
    message: string,
    meta: Record<string, any>,
    fn: () => Promise<T>
  ): Promise<T> {
    const start = Date.now();
    const tenantId = meta.tenantId as number | undefined;

    try {
      const result = await fn();
      const duration = Date.now() - start;

      // Persist with duration
      try {
        await strapi.entityService.create("api::log.log" as any, {
          data: {
            level: "info",
            source,
            message: `${message} — completed`,
            meta: { ...meta, durationMs: duration },
            stack: null,
            duration,
            timestamp: new Date().toISOString(),
            tenant: tenantId || null,
          },
        } as any);
      } catch (_) {}

      strapi.log.info(`[${source}] ${message} — ${duration}ms`);
      return result;
    } catch (err: any) {
      const duration = Date.now() - start;
      await this.write(
        "error",
        source,
        `${message} — failed after ${duration}ms`,
        { ...meta, durationMs: duration },
        err,
        tenantId
      );
      throw err;
    }
  },
};

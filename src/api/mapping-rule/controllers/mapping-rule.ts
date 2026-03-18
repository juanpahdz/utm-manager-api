import { factories } from "@strapi/strapi";

/**
 * Validates a single value: lowercase, no spaces, no accents, only a-z0-9_
 */
function validateValue(val: string, label: string): string | null {
  if (!val) return null;
  if (val !== val.toLowerCase())
    return `${label} "${val}" contiene mayúsculas. Solo se permiten minúsculas.`;
  if (/\s/.test(val))
    return `${label} "${val}" contiene espacios. Usa guiones bajos (_) en su lugar.`;
  if (/[áéíóúàèìòùâêîôûäëïöüñ]/i.test(val))
    return `${label} "${val}" contiene tildes o caracteres especiales.`;
  if (!/^[a-z0-9_]+$/.test(val))
    return `${label} "${val}" contiene caracteres no permitidos. Solo minúsculas, números y guiones bajos.`;
  return null;
}

/**
 * Validates all values in an outputValues object
 */
function validateOutputValues(outputValues: any): string | null {
  if (!outputValues || typeof outputValues !== "object") return null;
  for (const [key, val] of Object.entries(outputValues)) {
    if (typeof val !== "string" || !val) continue;
    const err = validateValue(val, `Valor de "${key}"`);
    if (err) return err;
  }
  return null;
}

export default factories.createCoreController(
  "api::mapping-rule.mapping-rule" as any,
  ({ strapi }) => ({
    /**
     * Override create to validate outputValues format.
     * Uses super.create() to ensure proper Strapi response format.
     */
    async create(ctx) {
      const { data } = ctx.request.body as any;
      const outErr = validateOutputValues(data?.outputValues);
      if (outErr) return ctx.badRequest(outErr);
      // Delegate to core controller (proper response transformation)
      return super.create(ctx);
    },

    /**
     * Override update to validate outputValues format.
     * Uses super.update() to ensure proper Strapi response format.
     */
    async update(ctx) {
      const { data } = ctx.request.body as any;
      if (data?.outputValues) {
        const outErr = validateOutputValues(data.outputValues);
        if (outErr) return ctx.badRequest(outErr);
      }
      // Delegate to core controller (proper response transformation)
      return super.update(ctx);
    },

    /**
     * POST /api/mapping-rules/:id/apply-to-combinations
     *
     * Retroactively applies this wildcard rule to all existing unmatched
     * combinations where the non-wildcard fields match.
     *
     * Wildcard matching (flexible): a combination only needs to satisfy the
     * non-"*" fields in the rule's inputCombination. Extra fields in the
     * combination are ignored. Missing "*" fields are also fine.
     */
    async applyToCombinations(ctx) {
      const { id } = ctx.params;

      // 1. Fetch the rule
      const rule = await strapi.entityService.findOne(
        "api::mapping-rule.mapping-rule" as any,
        id
      );
      if (!rule) return ctx.notFound("Regla no encontrada");

      const inputCombination = (rule as any).inputCombination as Record<string, string>;
      if (!inputCombination || typeof inputCombination !== "object") {
        return ctx.badRequest("La regla no tiene campos de entrada configurados");
      }

      // 2. Must be a wildcard rule (at least one * field)
      const nonWildcardEntries = Object.entries(inputCombination).filter(
        ([, v]) => v !== "*"
      );
      const hasWildcard = nonWildcardEntries.length < Object.keys(inputCombination).length;
      if (!hasWildcard) {
        return ctx.badRequest(
          "Esta función solo aplica a reglas genéricas (con wildcards *)"
        );
      }

      // 3. Get tenant
      const tenants = (await strapi.entityService.findMany(
        "api::tenant.tenant" as any,
        { limit: 1 } as any
      )) as any[];
      if (!tenants?.length) return ctx.badRequest("No hay tenant configurado");
      const tenantId = tenants[0].id;

      // 4. Fetch all combinations for this tenant (with mappingRule populated)
      const allCombos = (await strapi.entityService.findMany(
        "api::utm-combination.utm-combination" as any,
        {
          filters: { tenant: tenantId },
          populate: { mappingRule: true },
          limit: -1,
        } as any
      )) as any[];

      // 5. Keep only unmapped ones
      const unmapped = allCombos.filter((c) => !c.mappingRule);

      // 6. Apply flexible matching: all non-* rule fields must match in the combo
      let updatedCount = 0;
      for (const combo of unmapped) {
        const comboFields = (combo.fields as Record<string, string>) || {};
        const matches = nonWildcardEntries.every(
          ([key, value]) => comboFields[key] === value
        );
        if (!matches) continue;

        await strapi.entityService.update(
          "api::utm-combination.utm-combination" as any,
          combo.id,
          {
            data: {
              mappingRule: Number(id),
              outputValues: (rule as any).outputValues,
              matchType: "wildcard",
            },
          } as any
        );
        updatedCount++;
      }

      strapi.log.info(
        `[applyToCombinations] Rule "${ (rule as any).name}" (id=${id}) applied to ${updatedCount}/${unmapped.length} unmapped combinations.`
      );

      return ctx.send({
        data: {
          updatedCount,
          scanned: unmapped.length,
          ruleId: id,
          ruleName: (rule as any).name,
        },
      });
    },
  })
);

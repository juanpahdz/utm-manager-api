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
 * Validates that a field name is lowercase, no spaces, no accents, only a-z0-9_
 */
function validateFieldName(name: string): string | null {
  if (!name) return "El nombre del campo es obligatorio.";
  return validateValue(name, "El nombre");
}

/**
 * Validates option values if present
 */
function validateOptions(options: any): string | null {
  if (!options || !Array.isArray(options)) return null;
  for (const opt of options) {
    if (!opt.value) continue;
    const err = validateValue(opt.value, `Valor de opción`);
    if (err) return `Opción inválida — ${err}`;
  }
  return null;
}

export default factories.createCoreController(
  "api::custom-utm-field.custom-utm-field" as any,
  ({ strapi }) => ({
    /**
     * Override create to validate field name format.
     * Uses super.create() to ensure proper Strapi response format.
     */
    async create(ctx) {
      const { data } = ctx.request.body as any;
      const nameError = validateFieldName(data?.name);
      if (nameError) return ctx.badRequest(nameError);
      const optError = validateOptions(data?.options);
      if (optError) return ctx.badRequest(optError);
      if (data?.defaultValue) {
        const dvError = validateValue(data.defaultValue, "Valor por defecto");
        if (dvError) return ctx.badRequest(dvError);
      }
      // Delegate to core controller (proper response transformation)
      return super.create(ctx);
    },

    /**
     * Override update to validate field name format.
     * Uses super.update() to ensure proper Strapi response format.
     */
    async update(ctx) {
      const { data } = ctx.request.body as any;
      if (data?.name) {
        const nameError = validateFieldName(data.name);
        if (nameError) return ctx.badRequest(nameError);
      }
      if (data?.options) {
        const optError = validateOptions(data.options);
        if (optError) return ctx.badRequest(optError);
      }
      if (data?.defaultValue) {
        const dvError = validateValue(data.defaultValue, "Valor por defecto");
        if (dvError) return ctx.badRequest(dvError);
      }
      // Delegate to core controller (proper response transformation)
      return super.update(ctx);
    },

    /**
     * Override delete to prevent removing a field that is in use
     * by mapping rules or utm combinations.
     * Uses super.delete() for proper Strapi response format after safety check.
     */
    async delete(ctx) {
      const { id } = ctx.params;

      // 1. Get the field to know its name
      const field = await strapi.entityService.findOne(
        "api::custom-utm-field.custom-utm-field" as any,
        id
      );

      if (!field) {
        return ctx.notFound("Campo no encontrado");
      }

      const fieldName = (field as any).name;

      // 2. Check mapping rules that use this field in outputValues
      const allRules = await strapi.entityService.findMany(
        "api::mapping-rule.mapping-rule" as any,
        { limit: 1000 } as any
      );

      const rulesUsingField = (allRules as any[]).filter((rule) => {
        if (!rule.outputValues || typeof rule.outputValues !== "object")
          return false;
        return Object.keys(rule.outputValues).includes(fieldName);
      });

      // 3. Check utm combinations that use this field in outputValues
      const allCombinations = await strapi.entityService.findMany(
        "api::utm-combination.utm-combination" as any,
        { limit: 1000 } as any
      );

      const combosUsingField = (allCombinations as any[]).filter((combo) => {
        if (!combo.outputValues || typeof combo.outputValues !== "object")
          return false;
        return Object.keys(combo.outputValues).includes(fieldName);
      });

      // 4. If in use, reject with details
      if (rulesUsingField.length > 0 || combosUsingField.length > 0) {
        const usedIn: string[] = [];
        if (rulesUsingField.length > 0) {
          const ruleNames = rulesUsingField.map((r) => r.name).join(", ");
          usedIn.push(
            `${rulesUsingField.length} regla(s) de mapeo: ${ruleNames}`
          );
        }
        if (combosUsingField.length > 0) {
          usedIn.push(
            `${combosUsingField.length} combinación(es) conciliada(s)`
          );
        }

        return ctx.badRequest(
          `No se puede eliminar el campo "${
            (field as any).displayName
          }" porque está en uso en: ${usedIn.join(" y ")}.`,
          {
            code: "FIELD_IN_USE",
            fieldName,
            rulesCount: rulesUsingField.length,
            combinationsCount: combosUsingField.length,
            ruleNames: rulesUsingField.map((r) => r.name),
          }
        );
      }

      // 5. Safe to delete — delegate to core controller
      return super.delete(ctx);
    },

    /**
     * POST /api/custom-utm-fields/:id/add-suggestion
     * Appends a new suggestion value to a text-type field's options array.
     * Silently no-ops if the value already exists (idempotent).
     * Only works on fieldType === "text" fields.
     */
    async addSuggestion(ctx) {
      const { id } = ctx.params;
      const { value } = (ctx.request.body as any) || {};

      if (!value || typeof value !== "string") {
        return ctx.badRequest("value es requerido");
      }

      // Sanitize: lowercase, no accents, spaces→underscores, only a-z0-9_
      const sanitized = value
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/\s+/g, "_")
        .replace(/[^a-z0-9_]/g, "");

      if (!sanitized) return ctx.badRequest("Valor inválido");

      const field = await strapi.entityService.findOne(
        "api::custom-utm-field.custom-utm-field" as any,
        id
      );
      if (!field) return ctx.notFound("Campo no encontrado");
      if ((field as any).fieldType !== "text") {
        return ctx.badRequest("Solo los campos de tipo texto admiten sugerencias");
      }

      const current: Array<{ value: string; label: string }> =
        (field as any).options || [];

      // Idempotent — skip if already present
      if (current.some((o) => o.value === sanitized)) {
        return ctx.send({ data: { added: false, value: sanitized } });
      }

      await strapi.entityService.update(
        "api::custom-utm-field.custom-utm-field" as any,
        id,
        {
          data: {
            options: [...current, { value: sanitized, label: sanitized }],
          },
        } as any
      );

      return ctx.send({ data: { added: true, value: sanitized } });
    },
  })
);

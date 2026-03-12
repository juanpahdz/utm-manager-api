import { factories } from '@strapi/strapi';

/**
 * Validates a single value: lowercase, no spaces, no accents, only a-z0-9_
 */
function validateValue(val: string, label: string): string | null {
  if (!val) return null;
  if (val !== val.toLowerCase()) return `${label} "${val}" contiene mayúsculas. Solo se permiten minúsculas.`;
  if (/\s/.test(val)) return `${label} "${val}" contiene espacios. Usa guiones bajos (_) en su lugar.`;
  if (/[áéíóúàèìòùâêîôûäëïöüñ]/i.test(val)) return `${label} "${val}" contiene tildes o caracteres especiales.`;
  if (!/^[a-z0-9_]+$/.test(val)) return `${label} "${val}" contiene caracteres no permitidos. Solo minúsculas, números y guiones bajos.`;
  return null;
}

/**
 * Validates all values in an outputValues object
 */
function validateOutputValues(outputValues: any): string | null {
  if (!outputValues || typeof outputValues !== 'object') return null;
  for (const [key, val] of Object.entries(outputValues)) {
    if (typeof val !== 'string' || !val) continue;
    const err = validateValue(val, `Valor de "${key}"`);
    if (err) return err;
  }
  return null;
}

export default factories.createCoreController('api::mapping-rule.mapping-rule' as any, ({ strapi }) => ({
  /**
   * Override create to validate outputValues format.
   */
  async create(ctx) {
    const { data } = ctx.request.body as any;
    const outErr = validateOutputValues(data?.outputValues);
    if (outErr) return ctx.badRequest(outErr);
    // Delegate to entity service
    const entity = await strapi.entityService.create(
      'api::mapping-rule.mapping-rule' as any,
      { data } as any
    );
    return { data: entity };
  },

  /**
   * Override update to validate outputValues format.
   */
  async update(ctx) {
    const { id } = ctx.params;
    const { data } = ctx.request.body as any;
    if (data?.outputValues) {
      const outErr = validateOutputValues(data.outputValues);
      if (outErr) return ctx.badRequest(outErr);
    }
    // Delegate to entity service
    const entity = await strapi.entityService.update(
      'api::mapping-rule.mapping-rule' as any,
      id,
      { data } as any
    );
    return { data: entity };
  },
}));

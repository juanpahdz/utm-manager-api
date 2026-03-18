/**
 * Custom routes for Mapping Rule — loaded BEFORE core routes (01- prefix).
 */
export default {
  routes: [
    /**
     * POST /api/mapping-rules/:id/apply-to-combinations
     * Retroactively applies a wildcard rule to all existing unmapped combinations
     * whose non-wildcard fields match.
     * NOTE: must be before /:id routes so "apply-to-combinations" is not treated as an id.
     */
    {
      method: "POST",
      path: "/mapping-rules/:id/apply-to-combinations",
      handler: "mapping-rule.applyToCombinations",
      config: {
        auth: { scope: [] },
      },
    },
  ],
};

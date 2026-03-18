/**
 * Custom routes for Custom UTM Field — loaded BEFORE core routes (01- prefix).
 */
export default {
  routes: [
    /**
     * POST /api/custom-utm-fields/:id/add-suggestion
     * Adds a suggestion value to a text-type field.
     * NOTE: must be before /:id routes so "add-suggestion" is not treated as an id.
     */
    {
      method: "POST",
      path: "/custom-utm-fields/:id/add-suggestion",
      handler: "custom-utm-field.addSuggestion",
      config: {
        auth: { scope: [] },
      },
    },
  ],
};

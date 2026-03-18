/**
 * Custom routes for UTM Combination — loaded BEFORE core routes (01- prefix).
 */
export default {
  routes: [
    /**
     * GET /api/utm-combinations/export
     * Returns an Excel file with all combinations.
     * NOTE: must be registered BEFORE /:id routes so "export" is not treated as an id.
     */
    {
      method: "GET",
      path: "/utm-combinations/export",
      handler: "utm-combination.exportExcel",
      config: {
        auth: { scope: [] }, // requires authenticated user
      },
    },
    {
      method: "POST",
      path: "/utm-combinations/:id/execute",
      handler: "utm-combination.execute",
      config: {
        auth: { scope: [] }, // requires authenticated user
      },
    },
  ],
};

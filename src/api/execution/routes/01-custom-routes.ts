/**
 * Custom routes for Execution — loaded BEFORE core routes (01- prefix).
 */
export default {
  routes: [
    /**
     * POST /api/executions/execute-rules
     * Bulk-execute multiple mapping rules: create execution, process in background.
     * Body: { ruleIds: number[] }
     */
    {
      method: "POST",
      path: "/executions/execute-rules",
      handler: "execution.executeRules",
      config: {
        auth: { scope: [] },
      },
    },
  ],
};

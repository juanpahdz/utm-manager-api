/**
 * Custom routes for Contact — loaded BEFORE core routes (01- prefix).
 */
export default {
  routes: [
    {
      method: "POST",
      path: "/contacts/ingest-ghl",
      handler: "contact.ingestGhl",
      config: {
        auth: { scope: [] }, // requires authenticated user
      },
    },
    {
      method: "POST",
      path: "/contacts/sync-ghl",
      handler: "contact.syncGhl",
      config: {
        auth: { scope: [] },
      },
    },
  ],
};

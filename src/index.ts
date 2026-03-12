export default {
  /**
   * An asynchronous register function that runs before
   * your application is initialized.
   */
  register(/*{ strapi }*/) {},

  /**
   * An asynchronous bootstrap function that runs before
   * your application gets started.
   * Seeds the database with initial data for the UTM Management Plugin.
   */
  async bootstrap({ strapi }) {
    // ── 1. Setup Permissions for Authenticated Role ──
    await setupPermissions(strapi);

    // ── 2. Always ensure default user exists ──
    await createDefaultUser(strapi);

    // ── 3. Check if seed data already exists ──
    const existingTenants = await strapi.entityService.findMany('api::tenant.tenant');
    if (existingTenants && existingTenants.length > 0) {
      strapi.log.info('Seed data already exists, skipping...');
      return;
    }

    strapi.log.info('Seeding database with initial data...');

    // ── 4. Create default tenant ──
    const tenant = await strapi.entityService.create('api::tenant.tenant', {
      data: { name: 'Default Tenant', slug: 'default-tenant' },
    });

    // ── 5. Seed UTM Source Fields (detected from CRM) ──
    const sourceFieldsData = [
      { name: 'sessionSource', fieldType: 'detected', count: 0 },
      { name: 'utmMedium', fieldType: 'detected', count: 0 },
      { name: 'utmSource', fieldType: 'detected', count: 0 },
      { name: 'campaign', fieldType: 'detected', count: 0 },
      { name: 'adSource', fieldType: 'detected', count: 0 },
      { name: 'adId', fieldType: 'detected', count: 0 },
      { name: 'medium', fieldType: 'detected', count: 0 },
      { name: 'utmCampaign', fieldType: 'detected', count: 0 },
      { name: 'source', fieldType: 'detected', count: 0 },
      { name: 'campaignId', fieldType: 'detected', count: 0 },
      { name: 'adSetId', fieldType: 'detected', count: 0 },
      { name: 'utmContent', fieldType: 'detected', count: 0 },
      { name: 'mediumId', fieldType: 'detected', count: 0 },
      { name: 'formName', fieldType: 'detected', count: 0 },
      { name: 'formId', fieldType: 'detected', count: 0 },
    ];
    for (const sf of sourceFieldsData) {
      await strapi.entityService.create('api::utm-source-field.utm-source-field', {
        data: { ...sf, tenant: tenant.id },
      });
    }

    // ── 6. Seed Custom UTM Fields (output fields) ──
    const customFieldsData = [
      {
        name: 'utm_source', displayName: 'UTM Source', required: true,
        fieldType: 'text', defaultValue: '', options: null, sortOrder: 1,
      },
      {
        name: 'utm_medium', displayName: 'UTM Medium', required: true,
        fieldType: 'select', defaultValue: '',
        options: [
          { value: 'paid_search', label: 'Paid Search' },
          { value: 'paid_social', label: 'Paid Social' },
          { value: 'organic_search', label: 'Organic Search' },
          { value: 'organic_social', label: 'Organic Social' },
          { value: 'email', label: 'Email' },
          { value: 'referral', label: 'Referral' },
          { value: 'direct', label: 'Direct' },
          { value: 'display', label: 'Display' },
          { value: 'affiliate', label: 'Affiliate' },
        ],
        sortOrder: 2,
      },
      {
        name: 'utm_campaign', displayName: 'UTM Campaign', required: true,
        fieldType: 'text', defaultValue: '', options: null, sortOrder: 3,
      },
      {
        name: 'utm_type', displayName: 'Tipo de Campaña', required: false,
        fieldType: 'select', defaultValue: '',
        options: [
          { value: 'branding', label: 'Branding' },
          { value: 'performance', label: 'Performance' },
          { value: 'retargeting', label: 'Retargeting' },
          { value: 'prospecting', label: 'Prospecting' },
        ],
        sortOrder: 4,
      },
      {
        name: 'utm_agency', displayName: 'Agencia', required: false,
        fieldType: 'select', defaultValue: '',
        options: [
          { value: 'inhouse', label: 'Inhouse' },
          { value: 'agencia_a', label: 'Agencia A' },
          { value: 'agencia_b', label: 'Agencia B' },
          { value: 'freelancer', label: 'Freelancer' },
        ],
        sortOrder: 5,
      },
      {
        name: 'utm_comercial', displayName: 'Comercial', required: false,
        fieldType: 'select', defaultValue: '',
        options: [
          { value: 'juan_perez', label: 'Juan Pérez' },
          { value: 'maria_lopez', label: 'María López' },
          { value: 'carlos_garcia', label: 'Carlos García' },
          { value: 'ana_martin', label: 'Ana Martín' },
        ],
        sortOrder: 6,
      },
    ];
    for (const cf of customFieldsData) {
      await strapi.entityService.create('api::custom-utm-field.custom-utm-field', {
        data: { ...cf, tenant: tenant.id },
      });
    }

    // ── 7. Seed 2 UTM Combinations (unmapped — no rules yet) ──
    const combo1 = await strapi.entityService.create('api::utm-combination.utm-combination', {
      data: {
        fields: { sessionSource: 'google', utmMedium: 'cpc', campaign: 'spring_sale_2026', adSource: 'googleads' },
        count: 1, lastSeen: '2026-03-10T14:30:00.000Z', hash: 'combo_hash_1',
        tenant: tenant.id,
      },
    });

    const combo2 = await strapi.entityService.create('api::utm-combination.utm-combination', {
      data: {
        fields: { sessionSource: 'facebook', utmMedium: 'paid_social', adSource: 'meta', campaign: 'summer_leads_2026' },
        count: 1, lastSeen: '2026-03-09T11:20:00.000Z', hash: 'combo_hash_2',
        tenant: tenant.id,
      },
    });

    // ── 8. Seed 1 Contact per Combination ──
    const contact1 = await strapi.entityService.create('api::contact.contact', {
      data: {
        name: 'María García', email: 'maria.garcia@email.com', phone: '+34 612 345 678',
        utmCombination: combo1.id,
        utmFields: { sessionSource: 'google', utmMedium: 'cpc', campaign: 'spring_sale_2026', adSource: 'googleads' },
        tags: ['lead', 'primavera'], tenant: tenant.id,
      },
    });

    const contact2 = await strapi.entityService.create('api::contact.contact', {
      data: {
        name: 'Laura Fernández', email: 'laura.fernandez@email.com', phone: '+34 645 678 901',
        utmCombination: combo2.id,
        utmFields: { sessionSource: 'facebook', utmMedium: 'paid_social', adSource: 'meta', campaign: 'summer_leads_2026' },
        tags: ['lead', 'verano'], tenant: tenant.id,
      },
    });

    // ── 9. Seed Contact Ingress History (both contacts) ──
    await strapi.entityService.create('api::contact-ingress.contact-ingress', {
      data: {
        ingressDate: '2026-03-10T14:30:00.000Z',
        contactId: String(contact1.id), contactName: 'María García',
        contactEmail: 'maria.garcia@email.com', contactPhone: '+34 612 345 678',
        detectedUtms: { sessionSource: 'google', utmMedium: 'cpc', campaign: 'spring_sale_2026', adSource: 'googleads' },
        autoApplied: false, source: 'Formulario Landing Primavera',
        tenant: tenant.id,
      },
    });

    await strapi.entityService.create('api::contact-ingress.contact-ingress', {
      data: {
        ingressDate: '2026-03-09T11:20:00.000Z',
        contactId: String(contact2.id), contactName: 'Laura Fernández',
        contactEmail: 'laura.fernandez@email.com', contactPhone: '+34 645 678 901',
        detectedUtms: { sessionSource: 'facebook', utmMedium: 'paid_social', adSource: 'meta', campaign: 'summer_leads_2026' },
        autoApplied: false, source: 'Facebook Lead Ad',
        tenant: tenant.id,
      },
    });

    strapi.log.info('Database seeded successfully!');
  },
};

/**
 * Setup permissions for the Authenticated role to access all content type APIs.
 */
async function setupPermissions(strapi) {
  const authenticatedRole = await strapi
    .query('plugin::users-permissions.role')
    .findOne({ where: { type: 'authenticated' } });

  if (!authenticatedRole) {
    strapi.log.warn('Authenticated role not found, skipping permission setup');
    return;
  }

  const contentTypes = [
    'tenant', 'utm-source-field', 'custom-utm-field', 'mapping-rule',
    'utm-combination', 'contact', 'contact-ingress', 'execution-history',
  ];

  const actions = ['find', 'findOne', 'create', 'update', 'delete'];

  for (const ct of contentTypes) {
    for (const action of actions) {
      const actionId = `api::${ct}.${ct}.${action}`;

      const existing = await strapi
        .query('plugin::users-permissions.permission')
        .findOne({ where: { action: actionId, role: authenticatedRole.id } });

      if (!existing) {
        await strapi.query('plugin::users-permissions.permission').create({
          data: { action: actionId, role: authenticatedRole.id },
        });
      }
    }
  }

  strapi.log.info('Permissions configured for Authenticated role');
}

/**
 * Create the default user for frontend authentication.
 */
async function createDefaultUser(strapi) {
  const existingUser = await strapi
    .query('plugin::users-permissions.user')
    .findOne({ where: { email: 'admin@utmplugin.com' } });

  if (existingUser) {
    strapi.log.info('Default user already exists');
    return;
  }

  const authenticatedRole = await strapi
    .query('plugin::users-permissions.role')
    .findOne({ where: { type: 'authenticated' } });

  if (!authenticatedRole) {
    strapi.log.warn('Authenticated role not found, cannot create user');
    return;
  }

  await strapi.plugin('users-permissions').service('user').add({
    username: 'admin',
    email: 'admin@utmplugin.com',
    password: 'Admin123!',
    provider: 'local',
    confirmed: true,
    blocked: false,
    role: authenticatedRole.id,
  });

  strapi.log.info('Default user created: admin@utmplugin.com');
}

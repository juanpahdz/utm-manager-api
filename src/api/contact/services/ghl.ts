/**
 * GoHighLevel Integration Service
 *
 * Bidirectional sync between our UTM system and GHL contacts:
 * - Ingestion:  Webhook → fetch GHL contact → detect combinations → auto-push if rule matches
 * - Execution:  Manual "Ejecutar" → push mapped UTM values to all linked contacts
 *
 * Both flows share the same core push function (pushUtmToSingleContact).
 */
import crypto from "crypto";

// ═══════════════════════════════════════════════════════════════
// GHL API Configuration
// ═══════════════════════════════════════════════════════════════

const GHL_BASE_URL = "https://services.leadconnectorhq.com";

function getGhlHeaders() {
  const apiKey = process.env.GOHIGHLEVEL_API_KEY;
  if (!apiKey) throw new Error("GOHIGHLEVEL_API_KEY is not configured");
  return {
    Authorization: `Bearer ${apiKey}`,
    Version: "2021-07-28",
    Accept: "application/json",
    "Content-Type": "application/json",
  };
}

function getLocationId(): string {
  const locationId = process.env.GOHIGHLEVEL_LOCATION_ID;
  if (!locationId) throw new Error("GOHIGHLEVEL_LOCATION_ID is not configured");
  return locationId;
}

/**
 * Convert a field.name like "utm_comercial" → "UTM Comercial"
 * so GHL generates the correct fieldKey "contact.utm_comercial".
 */
function toGhlDisplayName(fieldName: string): string {
  return fieldName
    .split("_")
    .map((w) =>
      w.toLowerCase() === "utm" ? "UTM" : w.charAt(0).toUpperCase() + w.slice(1)
    )
    .join(" ");
}

// ═══════════════════════════════════════════════════════════════
// GHL API Helpers
// ═══════════════════════════════════════════════════════════════

async function fetchGhlContact(ghlContactId: string): Promise<any> {
  const res = await fetch(`${GHL_BASE_URL}/contacts/${ghlContactId}`, {
    headers: getGhlHeaders(),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`GHL GET contact error ${res.status}: ${body}`);
  }
  const data: any = await res.json();
  return data.contact || data;
}

// ═══════════════════════════════════════════════════════════════
// Utilities
// ═══════════════════════════════════════════════════════════════

function hashFields(fields: Record<string, string>): string {
  const sorted = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("&");
  return crypto.createHash("sha256").update(sorted).digest("hex").slice(0, 16);
}

function cleanAttribution(attr: any): Record<string, string> {
  if (!attr || typeof attr !== "object") return {};
  const clean: Record<string, string> = {};
  // Fields that are GHL control flags, not actual UTM data
  const CONTROL_FIELDS = new Set(["isFirst", "isLast"]);

  // GHL uses different key names for the same concept depending on the endpoint:
  //   list endpoint  → "utmSessionSource"
  //   single endpoint → "sessionSource"
  // Normalize to the single-endpoint name so hashes are consistent.
  const FIELD_ALIASES: Record<string, string> = {
    utmSessionSource: "sessionSource",
  };

  for (const [key, value] of Object.entries(attr)) {
    if (CONTROL_FIELDS.has(key)) continue;
    if (value !== null && value !== undefined && value !== "") {
      const normalizedKey = FIELD_ALIASES[key] ?? key;
      clean[normalizedKey] = String(value);
    }
  }
  return clean;
}

/**
 * Extract first and last attribution from a GHL contact.
 *
 * Two possible formats depending on the API endpoint:
 *   - List endpoint (GET /contacts/):  `attributions[]` array with `isFirst` / `isLast` flags
 *   - Single endpoint (GET /contacts/:id):  `attributionSource` (first) and `lastAttributionSource` (last) as top-level objects
 */
function extractAttributions(ghlContact: any): {
  first: Record<string, string>;
  last: Record<string, string>;
} {
  // ── Format 1: attributions array (from list/search endpoint) ──
  const attributions: any[] = ghlContact.attributions || [];
  if (attributions.length > 0) {
    let firstRaw: any = null;
    let lastRaw: any = null;
    for (const attr of attributions) {
      if (attr.isFirst) firstRaw = attr;
      if (attr.isLast) lastRaw = attr;
    }
    return {
      first: cleanAttribution(firstRaw),
      last: cleanAttribution(lastRaw),
    };
  }

  // ── Format 2: top-level objects (from single contact endpoint) ──
  const firstSource = ghlContact.attributionSource;
  const lastSource = ghlContact.lastAttributionSource;

  return {
    first: cleanAttribution(firstSource),
    last: cleanAttribution(lastSource),
  };
}

// ═══════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════

interface PushResult {
  ghlId: string;
  name: string;
  status: "success" | "failed" | "skipped";
  error?: string;
}

type FieldMap = Record<string, { firstGhlId: string; lastGhlId: string }>;

interface GhlFieldsResult {
  fieldMap: FieldMap;
  utmManualGhlId: string; // GHL field ID for the utm_manual checkbox
}

// ═══════════════════════════════════════════════════════════════
// Service
// ═══════════════════════════════════════════════════════════════

/**
 * Get the structured logger service.
 * Returns the logger if available, or a no-op fallback so ghl.ts
 * never crashes if the log content type hasn't been created yet.
 */
function getLogger() {
  try {
    return (strapi as any).service("api::log.logger");
  } catch {
    return null;
  }
}

export default {
  // ─────────────────────────────────────────────────────────
  // Data Layer: Combinations, Rules, Source Fields
  // ─────────────────────────────────────────────────────────

  /**
   * Find an existing combination by hash, or create a new one.
   * If a matching mapping rule exists, links it and stores output values.
   */
  async findOrCreateCombination(
    fields: Record<string, string>,
    tenantId: number
  ) {
    const hash = hashFields(fields);

    const existing = await strapi.entityService.findMany(
      "api::utm-combination.utm-combination" as any,
      {
        filters: { hash, tenant: tenantId },
        populate: { mappingRule: true },
        limit: 1,
      } as any
    );

    let combination: any;
    let outputValues: Record<string, string> | null = null;
    let ruleName: string | null = null;

    if (existing && (existing as any[]).length > 0) {
      // Combination exists — increment count
      combination = (existing as any[])[0];
      await strapi.entityService.update(
        "api::utm-combination.utm-combination" as any,
        combination.id,
        {
          data: {
            count: (combination.count || 0) + 1,
            lastSeen: new Date().toISOString(),
          },
        } as any
      );

      if (
        combination.outputValues &&
        Object.keys(combination.outputValues).length > 0
      ) {
        outputValues = combination.outputValues;
        if (combination.mappingRule) {
          ruleName = combination.mappingRule.name || null;
        }
      }
    } else {
      // New combination — create it
      combination = await strapi.entityService.create(
        "api::utm-combination.utm-combination" as any,
        {
          data: {
            fields,
            hash,
            count: 1,
            lastSeen: new Date().toISOString(),
            tenant: tenantId,
          },
        } as any
      );

      // Try to find a matching mapping rule
      const matchResult = await this.findMatchingRule(fields, tenantId);
      if (matchResult) {
        const isWildcard = matchResult.wildcardCount > 0;
        outputValues = matchResult.outputValues;
        ruleName = matchResult.name;
        await strapi.entityService.update(
          "api::utm-combination.utm-combination" as any,
          combination.id,
          {
            data: {
              outputValues,
              mappingRule: matchResult.id,
              matchType: isWildcard ? "wildcard" : "exact",
            },
          } as any
        );

        if (isWildcard) {
          strapi.log.info(
            `[GHL] Combination ${hash} matched via wildcard rule "${ruleName}" — kept for future specific conciliation`
          );
        }
      }
    }

    return { combination, outputValues, ruleName, matched: !!outputValues };
  },

  /**
   * Find a mapping rule whose inputCombination matches the given fields.
   *
   * Matching rules:
   *   - A field with value "*" is a wildcard → matches any value
   *   - A field with a specific value must match exactly
   *   - ALL input fields in the rule must be present in the combination
   *
   * Specificity: if multiple rules match, the most specific wins
   * (i.e. the one with the fewest wildcards). If tied, lower priority number wins.
   */
  async findMatchingRule(fields: Record<string, string>, tenantId: number) {
    const allRules = await strapi.entityService.findMany(
      "api::mapping-rule.mapping-rule" as any,
      {
        filters: { enabled: true, tenant: tenantId },
        sort: { priority: "asc" },
        limit: 1000,
      } as any
    );

    if (!allRules) return null;

    // Find ALL matching rules with their specificity score
    const matches: Array<{
      id: number;
      name: string;
      outputValues: Record<string, string>;
      priority: number;
      wildcardCount: number;
      exactCount: number;
    }> = [];

    for (const rule of allRules as any[]) {
      const input = rule.inputCombination;
      if (!input || typeof input !== "object") continue;

      let wildcardCount = 0;
      let exactCount = 0;

      const isMatch = Object.entries(input).every(([key, val]) => {
        if (val === "*") {
          // Wildcard: matches any value, just check the key exists
          wildcardCount++;
          return key in fields;
        }
        // Exact match
        if (fields[key] === val) {
          exactCount++;
          return true;
        }
        return false;
      });

      if (isMatch) {
        matches.push({
          id: rule.id,
          name: rule.name,
          outputValues: rule.outputValues,
          priority: rule.priority ?? 0,
          wildcardCount,
          exactCount,
        });
      }
    }

    if (matches.length === 0) return null;

    // Sort: most specific first (most exact matches), then by priority
    matches.sort((a, b) => {
      // More exact fields = more specific = wins
      if (b.exactCount !== a.exactCount) return b.exactCount - a.exactCount;
      // Fewer wildcards = more specific
      if (a.wildcardCount !== b.wildcardCount)
        return a.wildcardCount - b.wildcardCount;
      // Lower priority number = higher priority
      return a.priority - b.priority;
    });

    const best = matches[0];
    strapi.log.info(
      `[GHL] Matched rule "${best.name}" (${best.exactCount} exact, ${best.wildcardCount} wildcards)`
    );

    return {
      id: best.id,
      name: best.name,
      outputValues: best.outputValues,
      wildcardCount: best.wildcardCount,
    };
  },

  /**
   * Ensure source fields exist for all detected UTM field names.
   */
  async ensureSourceFields(fieldNames: string[], tenantId: number) {
    const existingFields = await strapi.entityService.findMany(
      "api::utm-source-field.utm-source-field" as any,
      { filters: { tenant: tenantId }, limit: 1000 } as any
    );

    const existingNames = new Set(
      (existingFields as any[]).map((f: any) => f.name)
    );

    for (const name of fieldNames) {
      if (!existingNames.has(name)) {
        await strapi.entityService.create(
          "api::utm-source-field.utm-source-field" as any,
          {
            data: {
              name,
              fieldType: "detected",
              count: 0,
              tenant: tenantId,
            },
          } as any
        );
      }
    }
  },

  // ─────────────────────────────────────────────────────────
  // GHL Infrastructure: Custom Field Folder & Fields
  // ─────────────────────────────────────────────────────────

  /**
   * Find or create the UTM Manager folder in GHL custom fields.
   * Strategy: check if any existing UTM field has a parentId → reuse that folder.
   */
  async ensureCustomFieldFolder(): Promise<string> {
    const locationId = getLocationId();
    const headers = getGhlHeaders();

    const res = await fetch(
      `${GHL_BASE_URL}/locations/${locationId}/customFields`,
      { headers }
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`GHL GET customFields error ${res.status}: ${body}`);
    }

    const data: any = await res.json();
    const allFields = data.customFields || [];

    // Check if any existing UTM field has a parentId (= folder)
    const utmField = allFields.find(
      (f: any) =>
        f.fieldKey &&
        (f.fieldKey.startsWith("contact.utm_") ||
          f.fieldKey.startsWith("contact.first_utm_")) &&
        f.parentId
    );

    if (utmField) {
      strapi.log.info(`[GHL] ✅ Found UTM folder: ${utmField.parentId}`);
      return utmField.parentId;
    }

    // No UTM folder found — create one
    strapi.log.info(`[GHL] Creating folder "UTM Manager"...`);
    const createRes = await fetch(
      `${GHL_BASE_URL}/locations/${locationId}/customFields`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "UTM Manager",
          dataType: "FOLDER",
          model: "contact",
        }),
      }
    );

    if (!createRes.ok) {
      const body = await createRes.text().catch(() => "");
      throw new Error(`GHL POST folder error ${createRes.status}: ${body}`);
    }

    const created: any = await createRes.json();
    const folderId = created.customField?.id || created.id;
    strapi.log.info(`[GHL] ✅ Created folder: ${folderId}`);
    return folderId;
  },

  /**
   * Ensure all required custom fields exist in GHL for the given tenant.
   * For each custom UTM field in our DB, ensures TWO GHL fields:
   *   - first_{name}  → first attribution (e.g. contact.first_utm_source)
   *   - {name}        → last attribution  (e.g. contact.utm_source)
   *
   * Returns a FieldMap: { fieldName → { firstGhlId, lastGhlId } }
   */
  async ensureCustomFields(
    tenantId: number,
    folderId: string
  ): Promise<GhlFieldsResult> {
    const locationId = getLocationId();
    const headers = getGhlHeaders();

    const customUtmFields = await strapi.entityService.findMany(
      "api::custom-utm-field.custom-utm-field" as any,
      { filters: { tenant: tenantId }, limit: 100 } as any
    );

    if (!customUtmFields || (customUtmFields as any[]).length === 0) {
      strapi.log.warn("[GHL] No custom UTM fields defined for tenant");
      return { fieldMap: {}, utmManualGhlId: "" };
    }

    // GET existing GHL custom fields
    const res = await fetch(
      `${GHL_BASE_URL}/locations/${locationId}/customFields`,
      { headers }
    );

    let existingGhlFields: any[] = [];
    if (res.ok) {
      const data: any = await res.json();
      existingGhlFields = data.customFields || [];
    }

    // Build lookup by fieldKey → GHL field
    const ghlFieldByKey = new Map<string, any>();
    for (const f of existingGhlFields) {
      if (f.fieldKey) ghlFieldByKey.set(f.fieldKey, f);
    }

    const fieldMap: FieldMap = {};

    for (const field of customUtmFields as any[]) {
      const firstKey = `contact.first_${field.name}`;
      const lastKey = `contact.${field.name}`;

      let firstGhlId = ghlFieldByKey.get(firstKey)?.id || "";
      let lastGhlId = ghlFieldByKey.get(lastKey)?.id || "";

      // Create first attribution field if missing
      if (!ghlFieldByKey.get(firstKey)) {
        const ghlName = `First ${toGhlDisplayName(field.name)}`;
        strapi.log.info(`[GHL] Creating field: "${ghlName}" → ${firstKey}`);
        const createRes = await fetch(
          `${GHL_BASE_URL}/locations/${locationId}/customFields`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: ghlName,
              dataType: "TEXT",
              model: "contact",
              parentId: folderId,
            }),
          }
        );
        if (createRes.ok) {
          const created: any = await createRes.json();
          firstGhlId = created.customField?.id || created.id || "";
          strapi.log.info(`[GHL] ✅ Created: ${firstKey} → ${firstGhlId}`);
        } else {
          const body = await createRes.text().catch(() => "");
          strapi.log.error(`[GHL] ❌ Failed to create ${firstKey}: ${body}`);
        }
      }

      // Create last attribution field if missing
      if (!ghlFieldByKey.get(lastKey)) {
        const ghlName = toGhlDisplayName(field.name);
        strapi.log.info(`[GHL] Creating field: "${ghlName}" → ${lastKey}`);
        const createRes = await fetch(
          `${GHL_BASE_URL}/locations/${locationId}/customFields`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              name: ghlName,
              dataType: "TEXT",
              model: "contact",
              parentId: folderId,
            }),
          }
        );
        if (createRes.ok) {
          const created: any = await createRes.json();
          lastGhlId = created.customField?.id || created.id || "";
          strapi.log.info(`[GHL] ✅ Created: ${lastKey} → ${lastGhlId}`);
        } else {
          const body = await createRes.text().catch(() => "");
          strapi.log.error(`[GHL] ❌ Failed to create ${lastKey}: ${body}`);
        }
      }

      fieldMap[field.name] = { firstGhlId, lastGhlId };
    }

    // ── Ensure utm_manual checkbox field exists ──
    const utmManualKey = "contact.utm_manual";
    let utmManualGhlId = ghlFieldByKey.get(utmManualKey)?.id || "";

    if (!ghlFieldByKey.get(utmManualKey)) {
      strapi.log.info(
        `[GHL] Creating field: "UTM Manual" → ${utmManualKey} (checkbox)`
      );
      const createRes = await fetch(
        `${GHL_BASE_URL}/locations/${locationId}/customFields`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "UTM Manual",
            dataType: "CHECKBOX",
            model: "contact",
            parentId: folderId,
            // GHL requires at least one option for CHECKBOX fields.
            // When checked, GHL returns ["Activado"]; when unchecked, [].
            options: ["Activado"],
          }),
        }
      );
      if (createRes.ok) {
        const created: any = await createRes.json();
        utmManualGhlId = created.customField?.id || created.id || "";
        strapi.log.info(
          `[GHL] ✅ Created: ${utmManualKey} → ${utmManualGhlId}`
        );
      } else {
        const body = await createRes.text().catch(() => "");
        strapi.log.error(
          `[GHL] ❌ Failed to create ${utmManualKey}: ${body}`
        );
      }
    } else {
      strapi.log.info(
        `[GHL] utm_manual field already exists: ${utmManualGhlId}`
      );
    }

    return { fieldMap, utmManualGhlId };
  },

  /**
   * Convenience: ensure GHL folder + fields are ready.
   * Call once before pushing to any contacts.
   */
  async ensureGhlFieldsReady(
    tenantId: number
  ): Promise<GhlFieldsResult> {
    const folderId = await this.ensureCustomFieldFolder();
    return this.ensureCustomFields(tenantId, folderId);
  },

  // ─────────────────────────────────────────────────────────
  // GHL Push: Core Shared Functions
  // ─────────────────────────────────────────────────────────

  /**
   * Resolve output values applying default values for blank fields.
   *
   * Logic per field:
   *   1. Rule has a non-empty value → use it
   *   2. Rule value is blank + custom field has defaultValue → use defaultValue
   *   3. Rule value is blank + no defaultValue → OMIT (don't overwrite what the contact already has in GHL)
   *
   * @returns A new object with only the fields that have a resolved value.
   */
  async resolveOutputValues(
    outputValues: Record<string, string>,
    tenantId: number
  ): Promise<Record<string, string>> {
    // Fetch custom UTM field definitions to get defaults
    const customFields = await strapi.entityService.findMany(
      "api::custom-utm-field.custom-utm-field" as any,
      { filters: { tenant: tenantId }, limit: 100 } as any
    );

    // Build defaults lookup: { fieldName → defaultValue }
    const defaults = new Map<string, string>();
    for (const f of (customFields || []) as any[]) {
      if (f.defaultValue && f.defaultValue.trim() !== "") {
        defaults.set(f.name, f.defaultValue);
      }
    }

    const resolved: Record<string, string> = {};

    for (const [fieldName, value] of Object.entries(outputValues)) {
      if (value && value.trim() !== "") {
        // 1. Rule has a value → use it
        resolved[fieldName] = value;
      } else if (defaults.has(fieldName)) {
        // 2. Blank (empty string) + has default → use default
        resolved[fieldName] = defaults.get(fieldName)!;
        strapi.log.info(
          `[GHL] Field "${fieldName}" blank → using default: "${resolved[fieldName]}"`
        );
      }
      // 3. Blank + no default → omit (don't touch the contact's existing value)
    }

    // 4. Also apply defaults for fields completely absent from the rule's outputValues
    //    (fields the user never touched when building the rule)
    for (const [fieldName, defaultValue] of defaults.entries()) {
      if (!(fieldName in resolved)) {
        resolved[fieldName] = defaultValue;
        strapi.log.info(
          `[GHL] Field "${fieldName}" absent from rule → using default: "${defaultValue}"`
        );
      }
    }

    return resolved;
  },

  /**
   * Build the GHL customField payload from output values.
   * Maps field names → GHL field IDs for first and/or last attribution.
   *
   * @param firstOutputValues  Values for first_utm_* fields (null to skip)
   * @param lastOutputValues   Values for utm_* fields (null to skip)
   * @param fieldMap           GHL field ID mapping from ensureGhlFieldsReady
   * @returns                  { ghlFieldId: value } payload for PUT
   */
  buildCustomFieldPayload(
    firstOutputValues: Record<string, string> | null,
    lastOutputValues: Record<string, string> | null,
    fieldMap: FieldMap
  ): Record<string, string> {
    const payload: Record<string, string> = {};

    if (firstOutputValues) {
      for (const [fieldName, value] of Object.entries(firstOutputValues)) {
        const mapping = fieldMap[fieldName];
        if (mapping?.firstGhlId) {
          payload[mapping.firstGhlId] = value;
        }
      }
    }

    if (lastOutputValues) {
      for (const [fieldName, value] of Object.entries(lastOutputValues)) {
        const mapping = fieldMap[fieldName];
        if (mapping?.lastGhlId) {
          payload[mapping.lastGhlId] = value;
        }
      }
    }

    return payload;
  },

  /**
   * Check if a GHL contact already has the expected custom field values.
   * Returns true if ALL expected values match → no update needed (omitido).
   */
  contactAlreadyHasValues(
    ghlContact: any,
    expectedPayload: Record<string, string>
  ): boolean {
    const currentFields = ghlContact.customFields || [];
    const currentMap = new Map<string, string>();

    if (Array.isArray(currentFields)) {
      for (const f of currentFields) {
        if (f.id && f.value != null) {
          currentMap.set(f.id, String(f.value));
        }
      }
    }

    return Object.entries(expectedPayload).every(
      ([fieldId, expectedValue]) => currentMap.get(fieldId) === expectedValue
    );
  },

  /**
   * PUT custom field values to a GHL contact.
   * Converts our { ghlFieldId: value } payload to GHL's expected array format.
   */
  async updateContactInGhl(
    ghlContactId: string,
    customFieldPayload: Record<string, string>
  ): Promise<void> {
    const headers = getGhlHeaders();
    const body = {
      customFields: Object.entries(customFieldPayload).map(([id, value]) => ({
        id,
        field_value: value,
      })),
    };

    strapi.log.info(
      `[GHL] PUT /contacts/${ghlContactId} — ${
        Object.keys(customFieldPayload).length
      } fields`
    );

    const res = await fetch(`${GHL_BASE_URL}/contacts/${ghlContactId}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new Error(`GHL PUT error ${res.status}: ${errBody}`);
    }
  },

  /**
   * ★ Core shared function: push UTM values to a single GHL contact.
   *
   * Used by both:
   *   - ingestFromGhl  → auto-push for 1 contact when rule matches
   *   - executeCombination → manual push for N contacts (loops calling this)
   *
   * Flow:
   *   1. Build expected custom field payload
   *   2. Fetch current contact from GHL (or reuse pre-fetched)
   *   3. Check if values already correct → "skipped" (omitido)
   *   4. If not → PUT to GHL → "success" / "failed"
   *
   * @param ghlContactId       GHL contact ID
   * @param contactName        Display name (for logging/results)
   * @param firstOutputValues  Output values for first_utm_* fields (null to skip)
   * @param lastOutputValues   Output values for utm_* fields (null to skip)
   * @param fieldMap           GHL field ID map from ensureGhlFieldsReady
   * @param ghlContact         Pre-fetched GHL contact (avoids extra API call)
   */
  async pushUtmToSingleContact(
    ghlContactId: string,
    contactName: string,
    firstOutputValues: Record<string, string> | null,
    lastOutputValues: Record<string, string> | null,
    fieldMap: FieldMap,
    ghlContact?: any,
    utmManualGhlId?: string
  ): Promise<PushResult> {
    if (!ghlContactId) {
      return {
        ghlId: "N/A",
        name: contactName,
        status: "failed",
        error: "Contact has no ghlId",
      };
    }

    try {
      // 0. Fetch contact early so we can check utm_manual
      const contact = ghlContact || (await fetchGhlContact(ghlContactId));

      // 0b. Check utm_manual flag — if true, skip this contact entirely
      if (utmManualGhlId) {
        const cfArray = contact.customFields || [];
        const manualField = Array.isArray(cfArray)
          ? cfArray.find((f: any) => f.id === utmManualGhlId)
          : null;
        // GHL checkbox: checked → ["Activado"] / true / "true" / "1"
        //              unchecked → [] / null / undefined
        const manualValue = manualField?.value;
        const isTruthy = (v: any) =>
          v === true || v === "true" || v === "1" || v === "Activado";
        const isManual =
          isTruthy(manualValue) ||
          (Array.isArray(manualValue) && manualValue.length > 0 && manualValue.some(isTruthy));

        if (isManual) {
          strapi.log.info(
            `[GHL] ⏭ ${contactName}: utm_manual activado — no se modifica`
          );
          return {
            ghlId: ghlContactId,
            name: contactName,
            status: "skipped",
            error: "utm_manual activado",
          };
        }
      }

      // 1. Build payload
      const payload = this.buildCustomFieldPayload(
        firstOutputValues,
        lastOutputValues,
        fieldMap
      );

      if (Object.keys(payload).length === 0) {
        strapi.log.info(`[GHL] ⏭ ${contactName}: no fields to update`);
        return {
          ghlId: ghlContactId,
          name: contactName,
          status: "skipped",
          error: "No fields to update",
        };
      }

      // 2. Check if values already correct → omitido
      if (this.contactAlreadyHasValues(contact, payload)) {
        strapi.log.info(
          `[GHL] ⏭ ${contactName}: values already correct (omitido)`
        );
        return {
          ghlId: ghlContactId,
          name: contactName,
          status: "skipped",
        };
      }

      // 4. Push to GHL
      await this.updateContactInGhl(ghlContactId, payload);
      strapi.log.info(`[GHL] ✅ ${contactName}: updated successfully`);

      return {
        ghlId: ghlContactId,
        name: contactName,
        status: "success",
      };
    } catch (err: any) {
      strapi.log.error(`[GHL] ❌ ${contactName}: ${err.message}`);
      const logger = getLogger();
      await logger?.error("ghl.pushContact", "Push to GHL failed", {
        ghlContactId,
        contactName,
      }, err);
      return {
        ghlId: ghlContactId,
        name: contactName,
        status: "failed",
        error: err.message,
      };
    }
  },

  // ─────────────────────────────────────────────────────────
  // Event & Execution Logging
  // ─────────────────────────────────────────────────────────

  /**
   * Create a per-contact event log. Automatically stamps eventDate.
   */
  async createEvent(eventData: Record<string, any>) {
    return strapi.entityService.create(
      "api::event.event" as any,
      {
        data: {
          ...eventData,
          eventDate: new Date().toISOString(),
        },
      } as any
    );
  },

  /**
   * Create an execution record that groups related events.
   */
  async createExecution(executionData: Record<string, any>) {
    return strapi.entityService.create(
      "api::execution.execution" as any,
      {
        data: {
          ...executionData,
          executionDate: new Date().toISOString(),
        },
      } as any
    );
  },

  /**
   * Update an existing execution record (for queue progress tracking).
   */
  async updateExecution(executionId: number, data: Record<string, any>) {
    return strapi.entityService.update(
      "api::execution.execution" as any,
      executionId,
      { data } as any
    );
  },

  /**
   * Compute the overall status from an array of per-contact push results.
   *   - All skipped → "skipped"
   *   - Mix of success + fail → "partial"
   *   - All fail → "failed"
   *   - Otherwise → "success"
   */
  computeOverallStatus(
    results: PushResult[]
  ): "success" | "partial" | "failed" | "skipped" {
    if (results.length === 0) return "success";

    const successCount = results.filter((r) => r.status === "success").length;
    const failCount = results.filter((r) => r.status === "failed").length;
    const skippedCount = results.filter((r) => r.status === "skipped").length;

    if (skippedCount === results.length) return "skipped";
    if (failCount > 0 && successCount > 0) return "partial";
    if (failCount > 0 && successCount === 0) return "failed";
    return "success";
  },

  // ─────────────────────────────────────────────────────────
  // Public API: Ingest & Execute
  // ─────────────────────────────────────────────────────────

  /**
   * Ingest a contact from GoHighLevel.
   *
   * Flow:
   *   1. Fetch GHL contact
   *   2. Extract first & last attribution → find or create combinations
   *   3. Register new source fields
   *   4. Create/update contact in our DB
   *   5. If any combination matched a rule → auto-push UTM values to GHL
   *   6. Record ingress event (enriched with push result if applicable)
   */
  async ingestFromGhl(ghlContactId: string, tenantId: number) {
    const logger = getLogger();
    const log = logger?.scoped("ghl.ingest", { ghlContactId, tenantId });
    await log?.info("Ingestion started");

    const ghlContact = await fetchGhlContact(ghlContactId);

    // ── Extract contact info ──
    const contactName =
      [ghlContact.firstName, ghlContact.lastName].filter(Boolean).join(" ") ||
      "Sin nombre";

    // ── Extract attributions from GHL's attributions array ──
    const { first: firstAttrRaw, last: lastAttrRaw } =
      extractAttributions(ghlContact);

    // ── Find or create combinations ──
    const firstResult =
      Object.keys(firstAttrRaw).length > 0
        ? await this.findOrCreateCombination(firstAttrRaw, tenantId)
        : null;

    const lastResult =
      Object.keys(lastAttrRaw).length > 0
        ? await this.findOrCreateCombination(lastAttrRaw, tenantId)
        : null;

    // ── Register source fields ──
    const allFieldNames = [
      ...new Set([...Object.keys(firstAttrRaw), ...Object.keys(lastAttrRaw)]),
    ];
    await this.ensureSourceFields(allFieldNames, tenantId);

    // ── Auto-push if any attribution matched a mapping rule ──
    let pushResult: PushResult | null = null;

    if (firstResult?.matched || lastResult?.matched) {
      strapi.log.info(
        `[GHL] Auto-push triggered for ${contactName} ` +
          `(first: ${firstResult?.matched ? "✓" : "✗"}, ` +
          `last: ${lastResult?.matched ? "✓" : "✗"})`
      );
      await log?.info("Auto-push triggered", {
        contactName,
        firstMatched: !!firstResult?.matched,
        lastMatched: !!lastResult?.matched,
        firstRule: firstResult?.ruleName,
        lastRule: lastResult?.ruleName,
      });

      const { fieldMap, utmManualGhlId } =
        await this.ensureGhlFieldsReady(tenantId);

      // Resolve defaults for blank fields before pushing
      const resolvedFirst =
        firstResult?.matched && firstResult.outputValues
          ? await this.resolveOutputValues(firstResult.outputValues, tenantId)
          : null;
      const resolvedLast =
        lastResult?.matched && lastResult.outputValues
          ? await this.resolveOutputValues(lastResult.outputValues, tenantId)
          : null;

      pushResult = await this.pushUtmToSingleContact(
        ghlContactId,
        contactName,
        resolvedFirst,
        resolvedLast,
        fieldMap,
        ghlContact, // reuse already-fetched contact
        utmManualGhlId
      );
    }

    // ── Record ingress event (per-contact log, no execution) ──
    await this.createEvent({
      eventType: "ingress",
      description: pushResult
        ? `Ingreso + auto-push: ${contactName}`
        : `Ingreso: ${contactName}`,
      contactName,
      contactGhlId: ghlContactId,
      firstAttributionFields:
        Object.keys(firstAttrRaw).length > 0 ? firstAttrRaw : null,
      lastAttributionFields:
        Object.keys(lastAttrRaw).length > 0 ? lastAttrRaw : null,
      firstMatched: firstResult?.matched ?? false,
      lastMatched: lastResult?.matched ?? false,
      outputValues: pushResult
        ? {
            ...(firstResult?.outputValues || {}),
            ...(lastResult?.outputValues || {}),
          }
        : null,
      status: pushResult?.status || "success",
      error: pushResult?.error || null,
      tenant: tenantId,
    });

    await log?.info("Ingestion completed", {
      contactName,
      pushStatus: pushResult?.status || "no_push",
      firstMatched: !!firstResult?.matched,
      lastMatched: !!lastResult?.matched,
    });

    return { pushResult };
  },

  /**
   * Sync combinations from GHL — runs entirely in background.
   *
   * Called via setImmediate from the controller after the execution
   * record has been created in "pending" status.
   *
   * Flow:
   *   1. status → "fetching": paginate GHL contacts, update affectedCount per page
   *   2. status → "processing": process each contact one-by-one
   *   3. status → final (success/partial/failed/skipped)
   */
  async runSyncInBackground(executionId: number, tenantId: number) {
    const logger = getLogger();
    const log = logger?.scoped("ghl.sync", { executionId, tenantId });
    await log?.info("Sync background process started");
    strapi.log.info(`[GHL] Sync ${executionId}: starting background process`);

    // ── Phase 1: Fetch contacts ──
    await this.updateExecution(executionId, { status: "fetching" });

    const locationId = getLocationId();
    const headers = getGhlHeaders();
    const pageSize = 100;
    let cursorId: string | undefined;
    let cursorAfter: number | undefined;
    let hasMore = true;
    let pageNum = 0;
    let ghlTotal: number | undefined;

    const allContacts: any[] = [];

    while (hasMore) {
      const url = new URL(`${GHL_BASE_URL}/contacts/`);
      url.searchParams.set("locationId", locationId);
      url.searchParams.set("limit", String(pageSize));
      if (cursorId) {
        url.searchParams.set("startAfterId", cursorId);
      }
      if (cursorAfter !== undefined) {
        url.searchParams.set("startAfter", String(cursorAfter));
      }

      const res = await fetch(url.toString(), { headers });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`GHL list contacts error ${res.status}: ${body}`);
      }

      const data: any = await res.json();
      const meta: any = data.meta || {};
      const contacts: any[] = data.contacts || [];

      // Capture total from first page
      if (ghlTotal === undefined && meta.total !== undefined) {
        ghlTotal = meta.total;
        await this.updateExecution(executionId, {
          affectedCount: ghlTotal,
          description: `Obteniendo contactos de GHL... 0 / ${ghlTotal}`,
        });
      }

      if (contacts.length === 0) {
        hasMore = false;
        break;
      }

      allContacts.push(...contacts);
      pageNum++;

      // Update progress with fetched/total
      const progressText = ghlTotal
        ? `Obteniendo contactos de GHL... ${allContacts.length} / ${ghlTotal}`
        : `Obteniendo contactos de GHL... ${allContacts.length} descargados`;

      await this.updateExecution(executionId, {
        description: progressText,
      });

      strapi.log.info(
        `[GHL] Sync ${executionId}: page ${pageNum}, fetched ${
          allContacts.length
        }/${ghlTotal ?? "?"} contacts`
      );

      // Use GHL cursor from meta for next page
      if (meta.nextPageUrl && meta.startAfterId) {
        cursorId = meta.startAfterId;
        cursorAfter = meta.startAfter;
      } else {
        hasMore = false;
      }
    }

    // Sort oldest → newest
    allContacts.sort(
      (a, b) =>
        new Date(a.dateAdded || 0).getTime() -
        new Date(b.dateAdded || 0).getTime()
    );

    strapi.log.info(
      `[GHL] Sync ${executionId}: fetching done — ${allContacts.length} contacts total`
    );

    // ── Phase 2: Process contacts one-by-one ──
    await this.updateExecution(executionId, {
      status: "processing",
      affectedCount: allContacts.length,
      description: `Procesando 0 / ${allContacts.length} contactos...`,
    });

    let newCombinations = 0;
    let contactsWithAttribution = 0;
    let contactsWithoutAttribution = 0;
    let successCount = 0;
    let failCount = 0;
    let skippedCount = 0;

    // Track pre-existing combination hashes
    const preExistingHashes = new Set<string>();
    const existingCombos = await strapi.entityService.findMany(
      "api::utm-combination.utm-combination" as any,
      { filters: { tenant: tenantId }, fields: ["hash"], limit: 10000 } as any
    );
    for (const c of (existingCombos as any[]) || []) {
      preExistingHashes.add(c.hash);
    }

    for (const ghlContact of allContacts) {
      const contactName =
        [ghlContact.firstName, ghlContact.lastName].filter(Boolean).join(" ") ||
        "Sin nombre";

      try {
        const { first: firstAttrRaw, last: lastAttrRaw } =
          extractAttributions(ghlContact);

        const hasFirst = Object.keys(firstAttrRaw).length > 0;
        const hasLast = Object.keys(lastAttrRaw).length > 0;

        if (!hasFirst && !hasLast) {
          contactsWithoutAttribution++;
          skippedCount++;

          await this.createEvent({
            eventType: "sync",
            description: `Sin atribución`,
            contactName,
            contactGhlId: ghlContact.id,
            firstSynced: "none",
            lastSynced: "none",
            status: "skipped",
            execution: executionId,
            tenant: tenantId,
          });

          await this.updateExecution(executionId, {
            skippedCount,
            successCount,
            failCount,
            description: `Procesando ${
              successCount + failCount + skippedCount
            } / ${allContacts.length} contactos...`,
          });
          continue;
        }

        contactsWithAttribution++;

        let firstSynced: "new" | "existing" | "none" = "none";
        let lastSynced: "new" | "existing" | "none" = "none";

        if (hasFirst) {
          const fHash = hashFields(firstAttrRaw);
          const isNew = !preExistingHashes.has(fHash);
          await this.findOrCreateCombination(firstAttrRaw, tenantId);
          firstSynced = isNew ? "new" : "existing";
          if (isNew) {
            newCombinations++;
            preExistingHashes.add(fHash);
          }
        }

        if (hasLast) {
          const lHash = hashFields(lastAttrRaw);
          const isNew = !preExistingHashes.has(lHash);
          await this.findOrCreateCombination(lastAttrRaw, tenantId);
          lastSynced = isNew ? "new" : "existing";
          if (isNew) {
            newCombinations++;
            preExistingHashes.add(lHash);
          }
        }

        const allFieldNames = [
          ...new Set([
            ...Object.keys(firstAttrRaw),
            ...Object.keys(lastAttrRaw),
          ]),
        ];
        await this.ensureSourceFields(allFieldNames, tenantId);

        // Determine if this contact yielded any NEW combinations
        const hasNewCombo = firstSynced === "new" || lastSynced === "new";
        const contactStatus = hasNewCombo ? "success" : "skipped";
        const contactDesc = hasNewCombo
          ? `Sincronizado: first=${firstSynced}, last=${lastSynced}`
          : `Combinación ya existente: first=${firstSynced}, last=${lastSynced}`;

        await this.createEvent({
          eventType: "sync",
          description: contactDesc,
          contactName,
          contactGhlId: ghlContact.id,
          firstAttributionFields: hasFirst ? firstAttrRaw : null,
          lastAttributionFields: hasLast ? lastAttrRaw : null,
          firstSynced,
          lastSynced,
          status: contactStatus,
          execution: executionId,
          tenant: tenantId,
        });

        if (hasNewCombo) {
          successCount++;
        } else {
          skippedCount++;
        }

        await this.updateExecution(executionId, {
          successCount,
          failCount,
          skippedCount,
          description: `Procesando ${
            successCount + failCount + skippedCount
          } / ${allContacts.length} contactos...`,
        });
      } catch (err: any) {
        await log?.error("Sync contact failed", {
          contactName,
          contactGhlId: ghlContact.id,
          processed: successCount + failCount + skippedCount,
          total: allContacts.length,
        }, err);

        await this.createEvent({
          eventType: "sync",
          description: `Error: ${err.message || String(err)}`,
          contactName,
          contactGhlId: ghlContact.id,
          firstSynced: "none",
          lastSynced: "none",
          status: "failed",
          error: err.message || String(err),
          execution: executionId,
          tenant: tenantId,
        });

        failCount++;

        await this.updateExecution(executionId, {
          successCount,
          failCount,
          skippedCount,
          description: `Procesando ${
            successCount + failCount + skippedCount
          } / ${allContacts.length} contactos...`,
        });
      }
    }

    // ── Phase 3: Final status ──
    const totalProcessed = successCount + failCount + skippedCount;
    const overallStatus =
      failCount === 0
        ? skippedCount === totalProcessed
          ? "skipped"
          : "success"
        : failCount === totalProcessed
        ? "failed"
        : "partial";

    await this.updateExecution(executionId, {
      description: `Sincronización GHL: ${totalProcessed} contactos escaneados, ${newCombinations} combinaciones nuevas`,
      affectedCount: totalProcessed,
      successCount,
      failCount,
      skippedCount,
      status: overallStatus,
    });

    strapi.log.info(
      `[GHL] Sync ${executionId} complete: ${totalProcessed} scanned, ` +
        `${newCombinations} new combos, ${failCount} errors`
    );
    await log?.info("Sync completed", {
      totalProcessed,
      newCombinations,
      successCount,
      failCount,
      skippedCount,
      overallStatus,
    });
  },

  /**
   * Push mapped UTM values to matching GHL contacts — runs entirely in background.
   *
   * Called via setImmediate from the controller after the execution
   * record has been created in "pending" status.
   *
   * Flow:
   *   1. status → "fetching": load combination, ensure GHL fields, paginate & match contacts
   *   2. status → "processing": push to each matching contact one-by-one
   *   3. status → final (success/partial/failed/skipped)
   */
  async runPushInBackground(
    executionId: number,
    combinationId: number,
    tenantId: number
  ) {
    const logger = getLogger();
    const log = logger?.scoped("ghl.push", { executionId, combinationId, tenantId });
    await log?.info("Push background process started");
    strapi.log.info(
      `[GHL] Push ${executionId}: starting background process for combination ${combinationId}`
    );

    // ── Phase 1: Fetch & match contacts ──
    await this.updateExecution(executionId, { status: "fetching" });

    // 1a. Get the combination with its mapping rule
    const combination = await strapi.entityService.findOne(
      "api::utm-combination.utm-combination" as any,
      combinationId,
      { populate: { mappingRule: true, tenant: true } } as any
    );

    if (!combination) {
      throw new Error(`Combination ${combinationId} not found`);
    }

    const outputValues = (combination as any).outputValues;
    if (!outputValues || Object.keys(outputValues).length === 0) {
      throw new Error(
        `Combination ${combinationId} has no mapped output values`
      );
    }

    const combinationHash = (combination as any).hash;
    const combinationFields = (combination as any).fields;
    const ruleName =
      (combination as any).mappingRule?.name ||
      `Actualización: ${Object.values(combinationFields || {}).join(" + ")}`;

    // Update execution with rule info
    await this.updateExecution(executionId, {
      ruleName,
      inputCombination: combinationFields,
      outputValues,
      description: `Buscando contactos que coincidan...`,
    });

    // 1b. Ensure GHL fields exist
    const { fieldMap, utmManualGhlId } =
      await this.ensureGhlFieldsReady(tenantId);
    const resolvedOutputValues = await this.resolveOutputValues(
      outputValues,
      tenantId
    );

    // 1c. Paginate through ALL GHL contacts and collect matching ones
    const locationId = getLocationId();
    const headers = getGhlHeaders();
    const pageSize = 100;
    let cursorId: string | undefined;
    let cursorAfter: number | undefined;
    let hasMore = true;
    let totalScanned = 0;
    let ghlTotal: number | undefined;

    const matchingContacts: Array<{
      ghlContact: any;
      contactName: string;
      matchesFirst: boolean;
      matchesLast: boolean;
    }> = [];

    while (hasMore) {
      const url = new URL(`${GHL_BASE_URL}/contacts/`);
      url.searchParams.set("locationId", locationId);
      url.searchParams.set("limit", String(pageSize));
      if (cursorId) {
        url.searchParams.set("startAfterId", cursorId);
      }
      if (cursorAfter !== undefined) {
        url.searchParams.set("startAfter", String(cursorAfter));
      }

      const res = await fetch(url.toString(), { headers });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`GHL list contacts error ${res.status}: ${body}`);
      }

      const data: any = await res.json();
      const meta: any = data.meta || {};
      const contacts: any[] = data.contacts || [];

      // Capture total from first page
      if (ghlTotal === undefined && meta.total !== undefined) {
        ghlTotal = meta.total;
      }

      if (contacts.length === 0) {
        hasMore = false;
        break;
      }

      totalScanned += contacts.length;

      for (const ghlContact of contacts) {
        const { first: firstAttr, last: lastAttr } =
          extractAttributions(ghlContact);

        // ── Projection-based matching ──
        // The list endpoint may return richer attribution data than the single
        // endpoint (extra fields like adSource, utmCampaignId, etc.).
        // So instead of hashing ALL extracted fields, we project the contact's
        // attribution down to only the keys that appear in combinationFields,
        // then compare those. This is the correct semantic: "this contact came
        // through the combination if it has AT LEAST those key-value pairs".
        const projectAndHash = (
          attr: Record<string, string>
        ): string | null => {
          if (Object.keys(attr).length === 0) return null;
          const projected: Record<string, string> = {};
          for (const key of Object.keys(combinationFields)) {
            if (attr[key] !== undefined) projected[key] = attr[key];
          }
          // Only match if ALL combination keys are present
          if (
            Object.keys(projected).length !== Object.keys(combinationFields).length
          )
            return null;
          return hashFields(projected);
        };

        const matchesFirst = projectAndHash(firstAttr) === combinationHash;
        const matchesLast = projectAndHash(lastAttr) === combinationHash;

        if (!matchesFirst && !matchesLast) continue;

        const contactName =
          [ghlContact.firstName, ghlContact.lastName]
            .filter(Boolean)
            .join(" ") || "Sin nombre";

        matchingContacts.push({
          ghlContact,
          contactName,
          matchesFirst,
          matchesLast,
        });
      }

      // Update progress: scanned vs total, matches found
      const scanProgress = ghlTotal
        ? `Escaneando contactos... ${totalScanned} / ${ghlTotal} revisados, ${matchingContacts.length} coinciden`
        : `Escaneando contactos... ${totalScanned} revisados, ${matchingContacts.length} coinciden`;

      await this.updateExecution(executionId, {
        affectedCount: matchingContacts.length,
        description: scanProgress,
      });

      // Use GHL cursor from meta for next page
      if (meta.nextPageUrl && meta.startAfterId) {
        cursorId = meta.startAfterId;
        cursorAfter = meta.startAfter;
      } else {
        hasMore = false;
      }
    }

    // Sort oldest → newest
    matchingContacts.sort(
      (a, b) =>
        new Date(a.ghlContact.dateAdded || 0).getTime() -
        new Date(b.ghlContact.dateAdded || 0).getTime()
    );

    // Update executionType based on match count
    await this.updateExecution(executionId, {
      executionType:
        matchingContacts.length === 1 ? "single_push" : "bulk_push",
      affectedCount: matchingContacts.length,
    });

    strapi.log.info(
      `[GHL] Push ${executionId}: fetching done — ${matchingContacts.length} matches out of ${totalScanned} contacts`
    );

    // ── Phase 2: Push to each matching contact ──
    await this.updateExecution(executionId, {
      status: "processing",
      description: `Procesando 0 / ${matchingContacts.length} contactos...`,
    });

    let successCount = 0;
    let failCount = 0;
    let skippedCount = 0;

    for (const {
      ghlContact,
      contactName,
      matchesFirst,
      matchesLast,
    } of matchingContacts) {
      const firstOut = matchesFirst ? resolvedOutputValues : null;
      const lastOut = matchesLast ? resolvedOutputValues : null;

      const result = await this.pushUtmToSingleContact(
        ghlContact.id,
        contactName,
        firstOut,
        lastOut,
        fieldMap,
        ghlContact,
        utmManualGhlId
      );

      // Create per-contact push event
      await this.createEvent({
        eventType: "push",
        description:
          result.status === "skipped"
            ? `Ya tenía los valores correctos`
            : result.status === "success"
            ? `Push exitoso`
            : `Error: ${result.error}`,
        contactName: result.name,
        contactGhlId: result.ghlId,
        outputValues,
        status: result.status,
        error: result.error || null,
        execution: executionId,
        tenant: tenantId,
      });

      if (result.status === "success") successCount++;
      else if (result.status === "failed") failCount++;
      else skippedCount++;

      // Update execution counts after each contact
      await this.updateExecution(executionId, {
        successCount,
        failCount,
        skippedCount,
      });
    }

    // ── Phase 3: Final status ──
    const finalStatus =
      failCount === 0
        ? skippedCount === matchingContacts.length
          ? "skipped"
          : "success"
        : failCount === matchingContacts.length
        ? "failed"
        : "partial";

    await this.updateExecution(executionId, {
      description: `Ejecución completada: ${successCount} éxito, ${failCount} fallidos, ${skippedCount} omitidos`,
      status: finalStatus,
      successCount,
      failCount,
      skippedCount,
    });

    strapi.log.info(
      `[GHL] Push ${executionId} complete: ${successCount} success, ${failCount} failed, ${skippedCount} skipped`
    );
    await log?.info("Push completed", {
      matchingContacts: matchingContacts.length,
      successCount,
      failCount,
      skippedCount,
      finalStatus,
    });
  },

  /**
   * Execute multiple mapping rules at once — runs entirely in background.
   *
   * Called via setImmediate from the controller after the execution
   * record has been created in "pending" status.
   *
   * Flow:
   *   1. status → "fetching": load all selected rules + their combinations,
   *      prepare GHL fields, paginate ALL GHL contacts, match each against
   *      the selected combinations.
   *   2. status → "processing": push to each matching contact one-by-one.
   *   3. status → final (success/partial/failed/skipped).
   *
   * Reuses ensureGhlFieldsReady, resolveOutputValues, pushUtmToSingleContact.
   */
  async runExecuteRulesInBackground(
    executionId: number,
    ruleIds: number[],
    tenantId: number
  ) {
    const logger = getLogger();
    const log = logger?.scoped("ghl.executeRules", { executionId, ruleIds, tenantId });
    await log?.info("ExecuteRules background process started", { ruleCount: ruleIds.length });
    strapi.log.info(
      `[GHL] ExecuteRules ${executionId}: starting background process for ${ruleIds.length} rules`
    );

    // ── Phase 1: Load rules, combinations, prepare GHL fields ──
    await this.updateExecution(executionId, { status: "fetching" });

    // 1a. Fetch the selected rules
    const rules: any[] = [];
    for (const ruleId of ruleIds) {
      const rule = await strapi.entityService.findOne(
        "api::mapping-rule.mapping-rule" as any,
        ruleId
      );
      if (rule && (rule as any).enabled) {
        rules.push(rule);
      }
    }

    if (rules.length === 0) {
      await log?.warn("No active rules found for execution", { requestedRuleIds: ruleIds });
      await this.updateExecution(executionId, {
        status: "skipped",
        description: "No se encontraron reglas activas para ejecutar.",
      });
      return;
    }

    await log?.info("Rules loaded", {
      loadedCount: rules.length,
      ruleNames: rules.map((r: any) => r.name),
    });

    // 1b. Fetch all combinations mapped to these rules
    const allCombinations = (await strapi.entityService.findMany(
      "api::utm-combination.utm-combination" as any,
      {
        filters: {
          tenant: tenantId,
          mappingRule: { id: { $in: ruleIds } },
        },
        populate: { mappingRule: true },
        limit: -1,
      } as any
    )) as any[];

    if (allCombinations.length === 0) {
      await this.updateExecution(executionId, {
        status: "skipped",
        description: "No hay combinaciones mapeadas para las reglas seleccionadas.",
      });
      return;
    }

    // Build lookup: hash → { combination, outputValues (resolved) }
    const { fieldMap, utmManualGhlId } = await this.ensureGhlFieldsReady(tenantId);

    // Pre-resolve output values for each combination
    const comboLookup = new Map<
      string,
      { combination: any; resolvedOutputValues: Record<string, string> }
    >();
    for (const combo of allCombinations) {
      const outputValues = combo.outputValues as Record<string, string>;
      if (!outputValues || Object.keys(outputValues).length === 0) continue;
      const resolved = await this.resolveOutputValues(outputValues, tenantId);
      comboLookup.set(combo.hash, { combination: combo, resolvedOutputValues: resolved });
    }

    if (comboLookup.size === 0) {
      await this.updateExecution(executionId, {
        status: "skipped",
        description: "Ninguna combinación tiene valores de salida configurados.",
      });
      return;
    }

    const ruleNames = rules.map((r: any) => r.name).join(", ");
    await this.updateExecution(executionId, {
      ruleName: `Ejecución masiva: ${rules.length} reglas`,
      description: `Buscando contactos que coincidan con ${comboLookup.size} combinaciones...`,
    });

    // 1c. Paginate through ALL GHL contacts and collect matching ones
    const locationId = getLocationId();
    const headers = getGhlHeaders();
    const pageSize = 100;
    let cursorId: string | undefined;
    let cursorAfter: number | undefined;
    let hasMore = true;
    let totalScanned = 0;
    let ghlTotal: number | undefined;

    // Each matching contact carries: which combo matched, which attribution (first/last)
    const matchingContacts: Array<{
      ghlContact: any;
      contactName: string;
      matchesFirst: { hash: string } | null;
      matchesLast: { hash: string } | null;
    }> = [];

    // Collect all combination field keys for projection
    const allComboFieldKeys = new Set<string>();
    for (const [, entry] of comboLookup) {
      const fields = entry.combination.fields as Record<string, string>;
      Object.keys(fields).forEach((k) => allComboFieldKeys.add(k));
    }

    while (hasMore) {
      const url = new URL(`${GHL_BASE_URL}/contacts/`);
      url.searchParams.set("locationId", locationId);
      url.searchParams.set("limit", String(pageSize));
      if (cursorId) {
        url.searchParams.set("startAfterId", cursorId);
      }
      if (cursorAfter !== undefined) {
        url.searchParams.set("startAfter", String(cursorAfter));
      }

      const res = await fetch(url.toString(), { headers });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`GHL list contacts error ${res.status}: ${body}`);
      }

      const data: any = await res.json();
      const meta: any = data.meta || {};
      const contacts: any[] = data.contacts || [];

      if (ghlTotal === undefined && meta.total !== undefined) {
        ghlTotal = meta.total;
        await this.updateExecution(executionId, {
          affectedCount: 0,
          description: `Obteniendo contactos de GHL... 0 / ${ghlTotal}`,
        });
      }

      if (contacts.length === 0) {
        hasMore = false;
        break;
      }

      totalScanned += contacts.length;

      for (const ghlContact of contacts) {
        const { first: firstAttr, last: lastAttr } = extractAttributions(ghlContact);

        // Try to match against any of our target combinations
        let matchedFirst: { hash: string } | null = null;
        let matchedLast: { hash: string } | null = null;

        for (const [comboHash, entry] of comboLookup) {
          const comboFields = entry.combination.fields as Record<string, string>;
          const comboKeys = Object.keys(comboFields);

          // Project contact attribution to only the keys in this combination
          const projectAndHash = (attr: Record<string, string>): boolean => {
            if (Object.keys(attr).length === 0) return false;
            const projected: Record<string, string> = {};
            for (const key of comboKeys) {
              if (attr[key] !== undefined) projected[key] = attr[key];
            }
            if (Object.keys(projected).length !== comboKeys.length) return false;
            return hashFields(projected) === comboHash;
          };

          if (!matchedFirst && projectAndHash(firstAttr)) {
            matchedFirst = { hash: comboHash };
          }
          if (!matchedLast && projectAndHash(lastAttr)) {
            matchedLast = { hash: comboHash };
          }
          if (matchedFirst && matchedLast) break;
        }

        if (!matchedFirst && !matchedLast) continue;

        const contactName =
          [ghlContact.firstName, ghlContact.lastName].filter(Boolean).join(" ") ||
          "Sin nombre";

        matchingContacts.push({
          ghlContact,
          contactName,
          matchesFirst: matchedFirst,
          matchesLast: matchedLast,
        });
      }

      // Update progress
      const scanProgress = ghlTotal
        ? `Escaneando contactos... ${totalScanned} / ${ghlTotal} revisados, ${matchingContacts.length} coinciden`
        : `Escaneando contactos... ${totalScanned} revisados, ${matchingContacts.length} coinciden`;

      await this.updateExecution(executionId, {
        affectedCount: matchingContacts.length,
        description: scanProgress,
      });

      if (meta.nextPageUrl && meta.startAfterId) {
        cursorId = meta.startAfterId;
        cursorAfter = meta.startAfter;
      } else {
        hasMore = false;
      }
    }

    // Sort oldest → newest
    matchingContacts.sort(
      (a, b) =>
        new Date(a.ghlContact.dateAdded || 0).getTime() -
        new Date(b.ghlContact.dateAdded || 0).getTime()
    );

    await this.updateExecution(executionId, {
      executionType: "bulk_push",
      affectedCount: matchingContacts.length,
    });

    strapi.log.info(
      `[GHL] ExecuteRules ${executionId}: fetching done — ${matchingContacts.length} matches out of ${totalScanned} contacts`
    );

    if (matchingContacts.length === 0) {
      await this.updateExecution(executionId, {
        status: "skipped",
        description: `Escaneo completado: ${totalScanned} contactos revisados, 0 coinciden con las reglas seleccionadas.`,
      });
      return;
    }

    // ── Phase 2: Push to each matching contact ──
    await this.updateExecution(executionId, {
      status: "processing",
      description: `Procesando 0 / ${matchingContacts.length} contactos...`,
    });

    let successCount = 0;
    let failCount = 0;
    let skippedCount = 0;

    for (const {
      ghlContact,
      contactName,
      matchesFirst,
      matchesLast,
    } of matchingContacts) {
      // Resolve output values for first and last attribution matches
      const firstEntry = matchesFirst ? comboLookup.get(matchesFirst.hash) : null;
      const lastEntry = matchesLast ? comboLookup.get(matchesLast.hash) : null;

      const firstOut = firstEntry ? firstEntry.resolvedOutputValues : null;
      const lastOut = lastEntry ? lastEntry.resolvedOutputValues : null;

      const result = await this.pushUtmToSingleContact(
        ghlContact.id,
        contactName,
        firstOut,
        lastOut,
        fieldMap,
        ghlContact,
        utmManualGhlId
      );

      // Create per-contact push event
      const comboEntry = firstEntry || lastEntry;
      await this.createEvent({
        eventType: "push",
        description:
          result.status === "skipped"
            ? `Ya tenía los valores correctos`
            : result.status === "success"
            ? `Push exitoso (ejecución masiva)`
            : `Error: ${result.error}`,
        contactName: result.name,
        contactGhlId: result.ghlId,
        outputValues: comboEntry?.resolvedOutputValues || null,
        status: result.status,
        error: result.error || null,
        execution: executionId,
        tenant: tenantId,
      });

      if (result.status === "success") successCount++;
      else if (result.status === "failed") failCount++;
      else skippedCount++;

      // Update execution counts after each contact
      const processed = successCount + failCount + skippedCount;
      await this.updateExecution(executionId, {
        successCount,
        failCount,
        skippedCount,
        description: `Procesando ${processed} / ${matchingContacts.length} contactos...`,
      });
    }

    // ── Phase 3: Final status ──
    const finalStatus =
      failCount === 0
        ? skippedCount === matchingContacts.length
          ? "skipped"
          : "success"
        : failCount === matchingContacts.length
        ? "failed"
        : "partial";

    await this.updateExecution(executionId, {
      description: `Ejecución masiva completada: ${successCount} éxito, ${failCount} fallidos, ${skippedCount} omitidos de ${matchingContacts.length} contactos`,
      status: finalStatus,
      successCount,
      failCount,
      skippedCount,
    });

    strapi.log.info(
      `[GHL] ExecuteRules ${executionId} complete: ${successCount} success, ${failCount} failed, ${skippedCount} skipped`
    );
    await log?.info("ExecuteRules completed", {
      matchingContacts: matchingContacts.length,
      successCount,
      failCount,
      skippedCount,
      finalStatus,
      ruleNames: rules.map((r: any) => r.name),
    });
  },
};

/**
 * UTM Combination Lifecycles
 *
 * After a new combination is created, check if it matches any existing
 * wildcard mapping rule. If so, auto-assign the rule and output values.
 *
 * This covers the case where a combination is detected during sync/ingress
 * and an existing wildcard rule already matches it.
 */

/**
 * Checks whether a combination's fields match a rule's inputCombination.
 *
 * Flexible wildcard matching:
 *  - "*" fields in the rule are completely ignored (combination doesn't
 *    need to have them at all).
 *  - The combination may have extra fields not in the rule — that's fine.
 *  - Only the non-"*" fields in the rule must exist in the combination
 *    with the exact same value.
 *
 * Example: rule = { medium: "paid_search", source: "*", adName: "*" }
 *   → matches ANY combination that has medium = "paid_search", regardless
 *     of the number or content of other fields.
 */
function matchesCombination(
  comboFields: Record<string, string>,
  ruleInput: Record<string, string>
): boolean {
  for (const [key, ruleValue] of Object.entries(ruleInput)) {
    if (ruleValue === "*") continue; // wildcard — skip entirely
    if (comboFields[key] !== ruleValue) return false; // must match exactly
  }
  return true;
}

export default {
  async beforeUpdate(event) {
    const { data } = event.params;

    // If matchType is being set to "exact", verify the linked rule has no wildcards
    if (data.matchType === "exact" && data.mappingRule) {
      const ruleId =
        typeof data.mappingRule === "object"
          ? data.mappingRule.id
          : data.mappingRule;
      if (ruleId) {
        const rule = (await strapi.entityService.findOne(
          "api::mapping-rule.mapping-rule" as any,
          ruleId
        )) as any;

        if (
          rule?.inputCombination &&
          typeof rule.inputCombination === "object"
        ) {
          const hasWildcard = Object.values(rule.inputCombination).some(
            (v) => v === "*"
          );
          if (hasWildcard) {
            // Auto-correct: force matchType to "wildcard"
            event.params.data.matchType = "wildcard";
            strapi.log.warn(
              `[Lifecycle] Combination update tried matchType=exact but rule ${ruleId} has wildcards. Corrected to wildcard.`
            );
          }
        }
      }
    }
  },

  async afterCreate(event) {
    const { result } = event;

    // Skip if already assigned to a mapping rule
    if (result.mappingRule) return;

    const comboFields = result.fields;
    if (!comboFields || typeof comboFields !== "object") return;

    try {
      // Get all enabled mapping rules, ordered by priority (lowest first = highest priority)
      const rules = await strapi.entityService.findMany(
        "api::mapping-rule.mapping-rule" as any,
        {
          filters: { enabled: true },
          sort: { priority: "asc" },
          limit: 10000,
        } as any
      );

      // Find the first matching wildcard rule
      for (const rule of rules as any[]) {
        const inputCombination = rule.inputCombination;
        if (!inputCombination || typeof inputCombination !== "object") continue;

        const hasWildcard = Object.values(inputCombination).some(
          (v) => v === "*"
        );
        if (!hasWildcard) continue;

        if (matchesCombination(comboFields, inputCombination)) {
          await strapi.entityService.update(
            "api::utm-combination.utm-combination" as any,
            result.id,
            {
              data: {
                mappingRule: rule.id,
                outputValues: rule.outputValues,
                matchType: "wildcard",
              },
            } as any
          );

          strapi.log.info(
            `[Wildcard] New combination ${result.id} auto-matched to rule "${rule.name}" (id=${rule.id}).`
          );
          break; // Use first matching rule (highest priority)
        }
      }
    } catch (err: any) {
      strapi.log.error(
        `[Wildcard] Error checking new combination ${result?.id}:`,
        err.message || err
      );
    }
  },
};

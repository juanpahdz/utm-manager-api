/**
 * Mapping Rule Lifecycles
 *
 * After a mapping rule is created or updated, re-evaluate all unmapped
 * UTM combinations to see if any match via wildcard.
 *
 * After a mapping rule is deleted, clear all combinations that were
 * wildcard-matched to it.
 */

/**
 * Checks whether a combination's fields match a rule's inputCombination.
 * - Both must have the exact same set of keys.
 * - Rule values of "*" match any combination value.
 * - All other rule values must match exactly.
 */
function matchesCombination(
  comboFields: Record<string, string>,
  ruleInput: Record<string, string>
): boolean {
  const comboKeys = Object.keys(comboFields).sort();
  const ruleKeys = Object.keys(ruleInput).sort();

  // Must have the same field keys
  if (comboKeys.length !== ruleKeys.length) return false;
  if (comboKeys.some((k, i) => k !== ruleKeys[i])) return false;

  // Check values: "*" matches anything, otherwise must be exact
  for (const [key, ruleValue] of Object.entries(ruleInput)) {
    if (ruleValue === "*") continue;
    if (comboFields[key] !== ruleValue) return false;
  }

  return true;
}

/**
 * Evaluate all unmapped combinations against a newly created / updated rule.
 * Only runs if the rule is enabled and has at least one wildcard ("*") field.
 */
async function evaluateWildcardMatches(rule: any) {
  if (!rule.enabled) return;

  const inputCombination = rule.inputCombination;
  if (!inputCombination || typeof inputCombination !== "object") return;

  const hasWildcard = Object.values(inputCombination).some((v) => v === "*");
  if (!hasWildcard) return;

  // Fetch all unmapped combinations
  const unmapped = await strapi.entityService.findMany(
    "api::utm-combination.utm-combination" as any,
    {
      filters: {
        mappingRule: { id: { $null: true } },
      },
      limit: 10000,
    } as any
  );

  let matchCount = 0;

  for (const combo of unmapped as any[]) {
    if (!combo.fields || typeof combo.fields !== "object") continue;

    if (matchesCombination(combo.fields, inputCombination)) {
      await strapi.entityService.update(
        "api::utm-combination.utm-combination" as any,
        combo.id,
        {
          data: {
            mappingRule: rule.id,
            outputValues: rule.outputValues,
            matchType: "wildcard",
          },
        } as any
      );
      matchCount++;
    }
  }

  if (matchCount > 0) {
    strapi.log.info(
      `[Wildcard] Rule "${rule.name}" (id=${rule.id}) matched ${matchCount} unmapped combinations.`
    );
  }
}

/**
 * When updating a rule, first clear all wildcard matches for it,
 * then re-evaluate from scratch.
 */
async function clearWildcardMatchesForRule(ruleId: number) {
  const wildcardMatched = await strapi.entityService.findMany(
    "api::utm-combination.utm-combination" as any,
    {
      filters: {
        mappingRule: { id: ruleId },
        matchType: "wildcard",
      },
      limit: 10000,
    } as any
  );

  for (const combo of wildcardMatched as any[]) {
    await strapi.entityService.update(
      "api::utm-combination.utm-combination" as any,
      combo.id,
      {
        data: {
          mappingRule: null,
          outputValues: null,
          matchType: null,
        },
      } as any
    );
  }

  return (wildcardMatched as any[]).length;
}

export default {
  async afterCreate(event) {
    const { result } = event;
    try {
      await evaluateWildcardMatches(result);
    } catch (err: any) {
      strapi.log.error(
        `[Wildcard] Error evaluating after create rule ${result?.id}:`,
        err.message || err
      );
    }
  },

  async afterUpdate(event) {
    const { result } = event;
    try {
      // 1. Clear all existing wildcard matches for this rule
      const cleared = await clearWildcardMatchesForRule(result.id);
      if (cleared > 0) {
        strapi.log.info(
          `[Wildcard] Cleared ${cleared} wildcard matches for rule "${result.name}" before re-evaluation.`
        );
      }

      // 2. Re-evaluate all unmapped combinations
      await evaluateWildcardMatches(result);
    } catch (err: any) {
      strapi.log.error(
        `[Wildcard] Error evaluating after update rule ${result?.id}:`,
        err.message || err
      );
    }
  },

  async beforeDelete(event) {
    const { params } = event;
    const ruleId = params?.where?.id;
    if (!ruleId) return;

    try {
      // Clear all combinations that point to this rule BEFORE Strapi
      // cascade-nullifies the relation (which would make them unfindable)
      const matched = await strapi.entityService.findMany(
        "api::utm-combination.utm-combination" as any,
        {
          filters: {
            mappingRule: { id: ruleId },
          },
          limit: 10000,
        } as any
      );

      for (const combo of matched as any[]) {
        await strapi.entityService.update(
          "api::utm-combination.utm-combination" as any,
          combo.id,
          {
            data: {
              mappingRule: null,
              outputValues: null,
              matchType: null,
            },
          } as any
        );
      }

      if ((matched as any[]).length > 0) {
        strapi.log.info(
          `[Lifecycle] Cleared ${
            (matched as any[]).length
          } combinations before deleting rule id=${ruleId}.`
        );
      }
    } catch (err: any) {
      strapi.log.error(
        `[Lifecycle] Error clearing combos before delete rule ${ruleId}:`,
        err.message || err
      );
    }
  },

  async afterDelete(event) {
    // Safety cleanup: find orphaned combinations (matchType set but no mappingRule)
    try {
      const orphans = await strapi.entityService.findMany(
        "api::utm-combination.utm-combination" as any,
        {
          filters: {
            mappingRule: { id: { $null: true } },
            matchType: { $notNull: true },
          },
          limit: 10000,
        } as any
      );

      for (const combo of orphans as any[]) {
        await strapi.entityService.update(
          "api::utm-combination.utm-combination" as any,
          combo.id,
          {
            data: {
              outputValues: null,
              matchType: null,
            },
          } as any
        );
      }

      if ((orphans as any[]).length > 0) {
        strapi.log.info(
          `[Lifecycle] Cleaned up ${
            (orphans as any[]).length
          } orphaned combinations after rule delete.`
        );
      }
    } catch (err: any) {
      strapi.log.error(
        `[Lifecycle] Error cleaning orphans after delete:`,
        err.message || err
      );
    }
  },
};

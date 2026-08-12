// Pure declarativeNetRequest rule builders. No chrome.* here — the service worker
// passes in the runtime extension id and the "is YouTube currently blocked" flag,
// and gets back plain rule objects. That keeps rule shapes unit-testable.
//
// Design (per domain group):
//   - main_frame navigation  -> REDIRECT to the bundled PIN page (FR6), carrying the
//                               original URL in the fragment so the page can return to it.
//   - sub_frame (embeds)     -> BLOCK outright (FR3): embeds are never PIN-prompted.
// A correct PIN adds a temporary higher-priority ALLOW rule (main_frame only), so the
// page loads while embeds stay blocked.

// Fixed ids for the always-present base rules (kept small + stable so reconcile can
// remove-then-add them every tick).
export const RULE_IDS = {
  ALWAYS_REDIRECT: 1,
  ALWAYS_BLOCK: 2,
  YT_REDIRECT: 3,
  YT_BLOCK: 4,
};

// Dynamic per-domain ALLOW (unlock) rules live in their own id range.
export const ALLOW_RULE_BASE = 9000;

const BASE_PRIORITY = 1;
const ALLOW_PRIORITY = 2; // higher than base; `allow` also outranks block/redirect.

/** Full URL of the bundled PIN page for a given extension id. */
export function blockedPageUrl(extensionId) {
  return `chrome-extension://${extensionId}/ui/blocked.html`;
}

function redirectRule(id, domains, extensionId) {
  return {
    id,
    priority: BASE_PRIORITY,
    action: {
      type: 'redirect',
      // \1 = the whole matched URL, appended to the PIN page as a fragment.
      redirect: { regexSubstitution: `${blockedPageUrl(extensionId)}#\\1` },
    },
    condition: {
      requestDomains: domains,
      regexFilter: '^(https?://.*)$',
      resourceTypes: ['main_frame'],
    },
  };
}

function blockRule(id, domains) {
  return {
    id,
    priority: BASE_PRIORITY,
    action: { type: 'block' },
    condition: {
      requestDomains: domains,
      resourceTypes: ['sub_frame'],
    },
  };
}

/** Temporary unlock rule: allow main_frame to a domain (embeds stay blocked). */
export function allowRule(id, domain) {
  return {
    id,
    priority: ALLOW_PRIORITY,
    action: { type: 'allow' },
    condition: { requestDomains: [domain], resourceTypes: ['main_frame'] },
  };
}

/**
 * The base rule set: always-blocked sites are always present; the YouTube pair is
 * included only when `youtubeActive` (i.e. inside the schedule window).
 */
export function buildBaseRules(config, extensionId, youtubeActive) {
  const rules = [
    redirectRule(RULE_IDS.ALWAYS_REDIRECT, config.alwaysBlocked, extensionId),
    blockRule(RULE_IDS.ALWAYS_BLOCK, config.alwaysBlocked),
  ];
  if (youtubeActive) {
    rules.push(redirectRule(RULE_IDS.YT_REDIRECT, config.scheduledDomains, extensionId));
    rules.push(blockRule(RULE_IDS.YT_BLOCK, config.scheduledDomains));
  }
  return rules;
}

/** Match a request hostname to one of the configured registrable domains. */
export function registrableForHost(host, domains) {
  const h = String(host).toLowerCase();
  return domains.find((d) => h === d || h.endsWith(`.${d}`)) || null;
}

// ── Unlock-rule bookkeeping ──────────────────────────────────────────────────
// The LIVE dynamic rule set is the source of truth for which unlocks exist, not
// the session-storage record: dynamic rules survive browser restarts and extension
// reloads, session storage does not. Anything derived from list position would also
// drift the moment a domain is added to or removed from config, so ids are
// allocated against the live rules and each rule carries its own domain.

export function isAllowRuleId(id) {
  return id >= ALLOW_RULE_BASE;
}

/** The domain an ALLOW rule unlocks, read back off the rule itself. */
export function allowRuleDomain(rule) {
  return rule?.condition?.requestDomains?.[0] ?? null;
}

/** The existing ALLOW rule for `domain`, if one is already live. */
export function findAllowRule(dynamicRules, domain) {
  return (
    dynamicRules.find((r) => isAllowRuleId(r.id) && allowRuleDomain(r) === domain) || null
  );
}

/** Lowest unused id in the ALLOW range. */
export function nextAllowId(dynamicRules) {
  const used = new Set(dynamicRules.map((r) => r.id));
  let id = ALLOW_RULE_BASE;
  while (used.has(id)) id += 1;
  return id;
}

/**
 * ALLOW rules that should no longer exist: expired, or with no matching live
 * unlock record (the orphan case — the record was wiped by a restart/reload while
 * the rule persisted, leaving the site permanently unblocked).
 */
export function staleAllowIds(dynamicRules, unlocks, nowMs) {
  const stale = [];
  for (const rule of dynamicRules) {
    if (!isAllowRuleId(rule.id)) continue;
    const domain = allowRuleDomain(rule);
    const info = domain ? unlocks[domain] : null;
    if (!info || info.ruleId !== rule.id || info.expiry <= nowMs) stale.push(rule.id);
  }
  return stale;
}

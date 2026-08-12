import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildBaseRules,
  allowRule,
  registrableForHost,
  findAllowRule,
  nextAllowId,
  staleAllowIds,
  blockedPageUrl,
  RULE_IDS,
  ALLOW_RULE_BASE,
} from '../src/rules.js';
import { config } from '../src/config.js';

const EXT_ID = 'abcdefghabcdefghabcdefghabcdefgh';

function byId(rules, id) {
  return rules.find((r) => r.id === id);
}

test('always-blocked rules are present even when YouTube is inactive', () => {
  const rules = buildBaseRules(config, EXT_ID, false);
  assert.equal(rules.length, 2);
  assert.ok(byId(rules, RULE_IDS.ALWAYS_REDIRECT));
  assert.ok(byId(rules, RULE_IDS.ALWAYS_BLOCK));
  assert.equal(byId(rules, RULE_IDS.YT_REDIRECT), undefined);
});

test('YouTube rules appear only when active', () => {
  const rules = buildBaseRules(config, EXT_ID, true);
  assert.equal(rules.length, 4);
  const ytRedirect = byId(rules, RULE_IDS.YT_REDIRECT);
  const ytBlock = byId(rules, RULE_IDS.YT_BLOCK);
  assert.deepEqual(ytRedirect.condition.requestDomains, config.scheduledDomains);
  assert.deepEqual(ytBlock.condition.requestDomains, config.scheduledDomains);
});

test('main_frame redirects to the PIN page; sub_frame is hard-blocked', () => {
  const rules = buildBaseRules(config, EXT_ID, true);
  const redirect = byId(rules, RULE_IDS.ALWAYS_REDIRECT);
  assert.deepEqual(redirect.condition.resourceTypes, ['main_frame']);
  assert.equal(redirect.action.type, 'redirect');
  assert.ok(redirect.action.redirect.regexSubstitution.startsWith(blockedPageUrl(EXT_ID)));
  assert.ok(redirect.action.redirect.regexSubstitution.includes('#\\1')); // carries original URL

  const block = byId(rules, RULE_IDS.ALWAYS_BLOCK);
  assert.deepEqual(block.condition.resourceTypes, ['sub_frame']);
  assert.equal(block.action.type, 'block');
});

test('allow (unlock) rule outranks base rules and is main_frame-only', () => {
  const base = buildBaseRules(config, EXT_ID, true);
  const allow = allowRule(ALLOW_RULE_BASE, 'linkedin.com');
  assert.equal(allow.action.type, 'allow');
  assert.deepEqual(allow.condition.resourceTypes, ['main_frame']); // embeds stay blocked
  assert.ok(allow.priority > base[0].priority);
});

test('registrableForHost matches domain + subdomains, rejects others', () => {
  const all = [...config.alwaysBlocked, ...config.scheduledDomains];
  assert.equal(registrableForHost('www.linkedin.com', all), 'linkedin.com');
  assert.equal(registrableForHost('linkedin.com', all), 'linkedin.com');
  assert.equal(registrableForHost('m.youtube.com', all), 'youtube.com');
  assert.equal(registrableForHost('notlinkedin.com', all), null);
  assert.equal(registrableForHost('example.com', all), null);
});

test('nextAllowId picks the lowest free id in the allow range', () => {
  const base = buildBaseRules(config, EXT_ID, true); // ids 1..4, below the allow range
  assert.equal(nextAllowId(base), ALLOW_RULE_BASE);

  const withOne = [...base, allowRule(ALLOW_RULE_BASE, 'linkedin.com')];
  assert.equal(nextAllowId(withOne), ALLOW_RULE_BASE + 1);

  // Reuses a hole left by an expired unlock.
  const withHole = [...base, allowRule(ALLOW_RULE_BASE + 1, 'facebook.com')];
  assert.equal(nextAllowId(withHole), ALLOW_RULE_BASE);
});

test('findAllowRule locates an unlock by domain, independent of id', () => {
  const rules = [
    allowRule(ALLOW_RULE_BASE + 7, 'linkedin.com'),
    allowRule(ALLOW_RULE_BASE, 'facebook.com'),
  ];
  assert.equal(findAllowRule(rules, 'linkedin.com').id, ALLOW_RULE_BASE + 7);
  assert.equal(findAllowRule(rules, 'x.com'), null);
});

test('staleAllowIds keeps live unlocks and drops expired ones', () => {
  const now = 1_000_000;
  const rules = [
    ...buildBaseRules(config, EXT_ID, true),
    allowRule(ALLOW_RULE_BASE, 'linkedin.com'),
    allowRule(ALLOW_RULE_BASE + 1, 'facebook.com'),
  ];
  const unlocks = {
    'linkedin.com': { ruleId: ALLOW_RULE_BASE, expiry: now + 60_000 },
    'facebook.com': { ruleId: ALLOW_RULE_BASE + 1, expiry: now - 1 },
  };
  assert.deepEqual(staleAllowIds(rules, unlocks, now), [ALLOW_RULE_BASE + 1]);
  assert.deepEqual(staleAllowIds(rules, unlocks, now + 60_000), [
    ALLOW_RULE_BASE,
    ALLOW_RULE_BASE + 1,
  ]);
});

test('staleAllowIds reaps orphans left after storage.session is cleared', () => {
  // The real-world failure: a browser restart / extension reload wipes the unlock
  // record, but the dynamic ALLOW rule persists and unblocks the site forever.
  const rules = [
    ...buildBaseRules(config, EXT_ID, false),
    allowRule(ALLOW_RULE_BASE, 'linkedin.com'),
    allowRule(ALLOW_RULE_BASE + 1, 'facebook.com'),
  ];
  assert.deepEqual(staleAllowIds(rules, {}, Date.now()), [
    ALLOW_RULE_BASE,
    ALLOW_RULE_BASE + 1,
  ]);
});

test('staleAllowIds drops a rule whose record points at a different id', () => {
  // Guards the old positional-id hazard: config edits used to re-map ids under
  // live unlocks, leaving a record and a rule that disagree.
  const rules = [allowRule(ALLOW_RULE_BASE + 2, 'linkedin.com')];
  const unlocks = {
    'linkedin.com': { ruleId: ALLOW_RULE_BASE, expiry: Date.now() + 60_000 },
  };
  assert.deepEqual(staleAllowIds(rules, unlocks, Date.now()), [ALLOW_RULE_BASE + 2]);
});

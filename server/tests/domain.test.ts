import { describe, expect, it } from 'vitest';
import {
  evaluateRule,
  patternToSqlLike,
  serviceMatchesPattern,
  isValidServiceName,
} from '../src/domain/rules';
import {
  assertTransition,
  canTransition,
  canAutoReopen,
  incidentFingerprint,
  InvalidIncidentTransitionError,
  severityRank,
} from '../src/domain/incidents';

describe('service matching', () => {
  it('matches exact service names case-insensitively', () => {
    expect(serviceMatchesPattern('checkout-api', 'checkout-api')).toBe(true);
    expect(serviceMatchesPattern('checkout-api', 'CHECKOUT-API')).toBe(true);
    expect(serviceMatchesPattern('checkout-api', 'checkout-api-2')).toBe(false);
  });

  it('supports glob star patterns without regex injection', () => {
    expect(serviceMatchesPattern('payments-*', 'payments-worker')).toBe(true);
    expect(serviceMatchesPattern('*-api', 'checkout-api')).toBe(true);
    expect(serviceMatchesPattern('pay*ments', 'payments')).toBe(true);
    expect(serviceMatchesPattern('pay*ments', 'payments-worker')).toBe(false);
    expect(serviceMatchesPattern('checkout-api', 'checkoutXapi')).toBe(false);
    expect(serviceMatchesPattern('*', 'anything')).toBe(true);
  });

  it('creates escaped SQL LIKE patterns', () => {
    expect(patternToSqlLike('checkout-*')).toBe('checkout-%');
    expect(patternToSqlLike('a_b%c')).toBe('a\\_b\\%c');
  });

  it('only accepts lowercase service identifiers', () => {
    expect(isValidServiceName('checkout-api')).toBe(true);
    expect(isValidServiceName('Checkout-API')).toBe(false);
    expect(isValidServiceName('-bad')).toBe(false);
  });
});

describe('evaluateRule', () => {
  const now = new Date('2026-06-01T12:00:00.000Z');
  const rule = { threshold: 5, windowSeconds: 120, cooldownSeconds: 300 };

  it('does not fire below the threshold', () => {
    const result = evaluateRule({
      rule,
      now,
      matchingEventCount: 4,
      latestEventAt: '2026-06-01T11:59:00.000Z',
      lastTriggeredAt: null,
    });
    expect(result.shouldFire).toBe(false);
    expect(result.reason).toBe('below_threshold');
    expect(result.conditionMet).toBe(false);
  });

  it('fires at exactly the threshold when the latest event is inside the window', () => {
    const result = evaluateRule({
      rule,
      now,
      matchingEventCount: 5,
      latestEventAt: '2026-06-01T11:59:00.000Z',
      lastTriggeredAt: null,
    });
    expect(result.shouldFire).toBe(true);
    expect(result.reason).toBe('fire');
    expect(result.windowStart).toBe('2026-06-01T11:58:00.000Z');
  });

  it('suppresses firing while cooldown is active', () => {
    const result = evaluateRule({
      rule,
      now,
      matchingEventCount: 10,
      latestEventAt: '2026-06-01T11:59:30.000Z',
      lastTriggeredAt: '2026-06-01T11:58:00.000Z',
    });
    expect(result.shouldFire).toBe(false);
    expect(result.reason).toBe('cooldown_active');
    expect(result.cooldownEndsAt).toBe('2026-06-01T12:03:00.000Z');
  });

  it('allows firing exactly when cooldown expires', () => {
    const result = evaluateRule({
      rule,
      now,
      matchingEventCount: 10,
      latestEventAt: '2026-06-01T11:59:59.000Z',
      lastTriggeredAt: '2026-06-01T11:55:00.000Z',
    });
    expect(result.cooldownActive).toBe(false);
    expect(result.shouldFire).toBe(true);
  });

  it('requires new evidence after the last firing, even with cooldown 0', () => {
    const noEvidence = evaluateRule({
      rule: { ...rule, cooldownSeconds: 0 },
      now,
      matchingEventCount: 10,
      latestEventAt: '2026-06-01T11:58:00.000Z',
      lastTriggeredAt: '2026-06-01T11:58:00.000Z',
    });
    expect(noEvidence.shouldFire).toBe(false);
    expect(noEvidence.reason).toBe('no_new_evidence');

    const newEvidence = evaluateRule({
      rule: { ...rule, cooldownSeconds: 0 },
      now,
      matchingEventCount: 10,
      latestEventAt: '2026-06-01T11:59:00.000Z',
      lastTriggeredAt: '2026-06-01T11:58:00.000Z',
    });
    expect(newEvidence.shouldFire).toBe(true);
  });

  it('handles an old latest event outside the window defensively', () => {
    const result = evaluateRule({
      rule,
      now,
      matchingEventCount: 8,
      latestEventAt: '2026-06-01T11:00:00.000Z',
      lastTriggeredAt: null,
    });
    expect(result.shouldFire).toBe(false);
    expect(result.conditionMet).toBe(false);
  });
});

describe('incident state machine', () => {
  it('permits the documented transitions', () => {
    expect(canTransition('open', 'acknowledged')).toBe(true);
    expect(canTransition('open', 'resolved')).toBe(false);
    expect(canTransition('acknowledged', 'resolved')).toBe(true);
    expect(canTransition('resolved', 'open')).toBe(true);
  });

  it('rejects invalid transitions', () => {
    expect(canTransition('acknowledged', 'open')).toBe(false);
    expect(canTransition('resolved', 'acknowledged')).toBe(false);
    expect(canTransition('open', 'open')).toBe(false);
    expect(canTransition('acknowledged', 'acknowledged')).toBe(false);
    expect(() => assertTransition('resolved', 'acknowledged')).toThrow(InvalidIncidentTransitionError);
  });

  it('never allows an incident to transition backwards implicitly', () => {
    expect(() => assertTransition('acknowledged', 'open')).toThrow(/Cannot transition/);
  });
});

describe('automatic reopen window', () => {
  const now = new Date('2026-06-01T12:00:00.000Z');

  it('is disabled when the window is zero', () => {
    expect(canAutoReopen('2026-06-01T11:59:00.000Z', now, 0)).toBe(false);
  });

  it('allows reopening within the window and at the exact boundary', () => {
    expect(canAutoReopen('2026-06-01T11:55:00.000Z', now, 300)).toBe(true);
    expect(canAutoReopen('2026-06-01T11:55:00.000Z', now, 299)).toBe(false);
    expect(canAutoReopen('2026-06-01T12:00:01.000Z', now, 300)).toBe(false);
  });

  it('requires a resolution timestamp', () => {
    expect(canAutoReopen(null, now, 300)).toBe(false);
  });
});

describe('fingerprints and severity ordering', () => {
  it('creates stable fingerprint values independent of casing', () => {
    expect(incidentFingerprint('rule_1', 'checkout-api', 'production')).toBe(
      incidentFingerprint('rule_1', 'CHECKOUT-API', 'PRODUCTION'),
    );
    expect(incidentFingerprint('rule_1', 'checkout-api', 'production')).not.toBe(
      incidentFingerprint('rule_2', 'checkout-api', 'production'),
    );
    expect(incidentFingerprint('rule_1', 'checkout-api', 'production')).not.toBe(
      incidentFingerprint('rule_1', 'checkout-api', 'staging'),
    );
  });

  it('orders severities', () => {
    expect(severityRank('critical')).toBeGreaterThan(severityRank('error'));
    expect(severityRank('error')).toBeGreaterThan(severityRank('warning'));
    expect(severityRank('warning')).toBeGreaterThan(severityRank('info'));
  });
});

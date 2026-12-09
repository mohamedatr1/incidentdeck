import type { AlertRule, Severity } from '../types';

export type RuleEvaluationReason =
  | 'fire'
  | 'below_threshold'
  | 'cooldown_active'
  | 'no_new_evidence';

export interface RuleEvaluationInput {
  rule: Pick<
    AlertRule,
    'threshold' | 'windowSeconds' | 'cooldownSeconds'
  >;
  now: Date;
  matchingEventCount: number;
  latestEventAt: string | null;
  lastTriggeredAt: string | null;
}

export interface RuleEvaluation {
  conditionMet: boolean;
  cooldownActive: boolean;
  hasNewEvidence: boolean;
  shouldFire: boolean;
  reason: RuleEvaluationReason;
  cooldownEndsAt: string | null;
  windowStart: string;
}

/**
 * Pure, clock-injected rule evaluation.
 *
 * Semantics:
 * - The window is inclusive: events with occurred_at in [now - window, now] count.
 * - The rule fires when the count is >= threshold.
 * - A cooldown starts at the moment an alert fires and blocks new firings while
 *   now < lastTriggeredAt + cooldown.
 * - Even after cooldown, at least one matching event must have occurred after
 *   the previous firing. Without this guard, cooldown=0 would re-fire on every
 *   evaluation using the same events.
 */
export function evaluateRule(input: RuleEvaluationInput): RuleEvaluation {
  const windowStart = new Date(input.now.getTime() - input.rule.windowSeconds * 1000).toISOString();
  const cooldownActive =
    input.lastTriggeredAt !== null &&
    input.rule.cooldownSeconds > 0 &&
    new Date(input.lastTriggeredAt).getTime() + input.rule.cooldownSeconds * 1000 > input.now.getTime();
  const hasNewEvidence =
    input.lastTriggeredAt === null ||
    (input.latestEventAt !== null &&
      new Date(input.latestEventAt).getTime() > new Date(input.lastTriggeredAt).getTime());
  const conditionMet =
    input.matchingEventCount >= input.rule.threshold &&
    input.latestEventAt !== null &&
    new Date(input.latestEventAt).getTime() >= new Date(windowStart).getTime();

  let reason: RuleEvaluationReason = 'fire';
  if (!conditionMet) reason = 'below_threshold';
  else if (cooldownActive) reason = 'cooldown_active';
  else if (!hasNewEvidence) reason = 'no_new_evidence';

  return {
    conditionMet,
    cooldownActive,
    hasNewEvidence,
    shouldFire: conditionMet && !cooldownActive && hasNewEvidence,
    reason,
    cooldownEndsAt:
      input.lastTriggeredAt !== null && input.rule.cooldownSeconds > 0
        ? new Date(
            new Date(input.lastTriggeredAt).getTime() + input.rule.cooldownSeconds * 1000,
          ).toISOString()
        : null,
    windowStart,
  };
}

/** Converts a supported glob (`*` only) to a case-insensitive regular expression. */
export function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`, 'i');
}

export function serviceMatchesPattern(pattern: string, service: string): boolean {
  return patternToRegExp(pattern).test(service);
}

/**
 * SQLite LIKE pattern for the same glob language. `%`, `_` and `\` are escaped
 * so user input cannot widen the match. Use with `LIKE ? ESCAPE '\'`.
 */
export function patternToSqlLike(pattern: string): string {
  const escaped = pattern
    .replace(/[\\%_]/g, (character) => `\\${character}`)
    .replace(/\*/g, '%');
  return escaped;
}

export function isValidServiceName(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,79}$/.test(value);
}

export function isSeverity(value: string): value is Severity {
  return value === 'info' || value === 'warning' || value === 'error' || value === 'critical';
}

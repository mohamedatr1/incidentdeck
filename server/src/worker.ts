import type { Logger } from './logger';
import type { RuleEngine } from './services/ruleEngine';
import type { WorkerLock } from './services/workerLock';

export interface RuleWorker {
  stop(): void;
  runNow(): void;
}

export function startRuleWorker(
  engine: RuleEngine,
  intervalMs: number,
  logger: Logger,
  lock?: WorkerLock,
): RuleWorker {
  let running = false;
  let stopped = false;

  const run = () => {
    if (running || stopped) return;
    if (lock && !lock.tryAcquire(new Date(), intervalMs * 2 + 15_000)) return;
    running = true;
    try {
      engine.runOnce();
    } catch (error) {
      logger.error({ err: error, event: 'rule_worker_failed' }, 'Rule worker iteration failed');
    } finally {
      running = false;
    }
  };

  const timer = setInterval(run, intervalMs);
  setImmediate(run);

  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
      lock?.release();
    },
    runNow(): void {
      run();
    },
  };
}

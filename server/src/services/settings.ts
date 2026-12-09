import type { Db } from '../db';
import { immediateTransaction } from '../db/transaction';
import { SettingsRepository } from '../db/repositories/settings';
import type { UserIdentity } from '../types';
import { AuditService, type Clock } from './audit';

export interface SettingsView {
  reopenWindowSeconds: number;
  organizationName: string;
  webhookUrl: string;
  maxReopens: number;
  suppressionWindowSeconds: number;
  pagingProvider: 'webhook' | 'pagerduty' | 'slack' | 'opsgenie';
  sessionTtlHours: number;
  updatedAt: string | null;
}

export class SettingsService {
  private readonly repository: SettingsRepository;

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly sessionTtlMs: number,
  ) {
    this.repository = new SettingsRepository(db);
  }

  getSuppressionWindowSeconds(): number {
    const raw = this.repository.get('incident.suppression_window_seconds');
    const value = raw === null ? Number.NaN : Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 604_800) return 0;
    return Math.floor(value);
  }

  getPagingProvider(): 'webhook' | 'pagerduty' | 'slack' | 'opsgenie' {
    const raw = this.repository.get('notifications.provider');
    return raw === 'pagerduty' || raw === 'slack' || raw === 'opsgenie' ? raw : 'webhook';
  }

  getMaxReopens(): number {
    const raw = this.repository.get('incident.max_reopens');
    const value = raw === null ? Number.NaN : Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 100) return 0;
    return Math.floor(value);
  }

  getWebhookUrl(): string {
    return this.repository.get('notifications.webhook_url') ?? '';
  }

  getReopenWindowSeconds(): number {
    const raw = this.repository.get('incident.reopen_window_seconds');
    const value = raw === null ? Number.NaN : Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 604_800) return 1800;
    return Math.floor(value);
  }

  get(): SettingsView {
    const all = this.repository.getAll();
    return {
      reopenWindowSeconds: this.getReopenWindowSeconds(),
      organizationName: all['organization.name'] || 'Local Operations',
      webhookUrl: all['notifications.webhook_url'] ?? '',
      maxReopens: this.getMaxReopens(),
      suppressionWindowSeconds: this.getSuppressionWindowSeconds(),
      pagingProvider: this.getPagingProvider(),
      sessionTtlHours: Math.round(this.sessionTtlMs / 3_600_000),
      updatedAt: this.repository.latestUpdatedAt(),
    };
  }

  update(
    actor: UserIdentity,
    patch: {
      reopenWindowSeconds?: number;
      organizationName?: string;
      webhookUrl?: string;
      maxReopens?: number;
      suppressionWindowSeconds?: number;
      pagingProvider?: 'webhook' | 'pagerduty' | 'slack' | 'opsgenie';
    },
  ): SettingsView {
    const now = this.clock.now().toISOString();
    immediateTransaction(this.db, () => {
      if (patch.reopenWindowSeconds !== undefined) {
        this.repository.set(
          'incident.reopen_window_seconds',
          String(patch.reopenWindowSeconds),
          now,
          actor.id,
        );
      }
      if (patch.organizationName !== undefined) {
        this.repository.set('organization.name', patch.organizationName, now, actor.id);
      }
      if (patch.webhookUrl !== undefined) {
        this.repository.set('notifications.webhook_url', patch.webhookUrl, now, actor.id);
      }
      if (patch.maxReopens !== undefined) {
        this.repository.set('incident.max_reopens', String(patch.maxReopens), now, actor.id);
      }
      if (patch.suppressionWindowSeconds !== undefined) {
        this.repository.set('incident.suppression_window_seconds', String(patch.suppressionWindowSeconds), now, actor.id);
      }
      if (patch.pagingProvider !== undefined) {
        this.repository.set('notifications.provider', patch.pagingProvider, now, actor.id);
      }
      this.audit.append(
        { kind: 'user', id: actor.id, label: actor.name },
        'settings.updated',
        'settings',
        null,
        patch,
      );
    });
    return this.get();
  }
}

import crypto from 'node:crypto';
import type { Logger } from '../logger';
import type { IncidentEventNotification } from './incidents';

export type { IncidentEventNotification };

/**
 * Outbound webhook notifications for incident lifecycle events.
 * Set `notifications.webhook_url` in Settings; optionally sign payloads
 * with NOTIFICATION_WEBHOOK_SECRET (HMAC-SHA256 in the
 * `x-incidentdeck-signature` header). Delivery failures are logged and
 * never thrown back into the incident mutation path.
 */
export class NotificationService {
  constructor(
    private readonly getWebhookUrl: () => string,
    private readonly secret: string | null,
    private readonly logger: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly getProvider: () => 'webhook' | 'pagerduty' | 'slack' | 'opsgenie' = () => 'webhook',
    private readonly pagerDutyRoutingKey: string | null = null,
  ) {}

  async notify(event: IncidentEventNotification): Promise<void> {
    const url = this.getWebhookUrl().trim();
    if (!url) return;
    const provider = this.getProvider();
    const incident = event.incident;
    let body: string;
    if (provider === 'pagerduty') {
      if (!this.pagerDutyRoutingKey) {
        this.logger.warn({ event: 'webhook_skipped', reason: 'missing_pagerduty_routing_key' }, 'PagerDuty routing key not configured; skipping notification');
        return;
      }
      body = JSON.stringify({
        routing_key: this.pagerDutyRoutingKey,
        event_action: event.type === 'resolved' ? 'resolve' : 'trigger',
        dedup_key: incident.id,
        payload: {
          summary: `[${incident.severity}] ${incident.title}`,
          source: 'IncidentDeck',
          severity: incident.severity,
          component: incident.service,
          group: incident.environment,
          custom_details: { id: incident.id, status: incident.status },
        },
      });
    } else if (provider === 'opsgenie') {
      const priorityBySeverity: Record<string, string> = {
        critical: 'P1',
        error: 'P2',
        warning: 'P3',
        info: 'P4',
      };
      body = JSON.stringify({
        message: `[${incident.severity}] ${incident.title}`,
        alias: incident.id,
        source: 'IncidentDeck',
        priority: priorityBySeverity[incident.severity] ?? 'P3',
        tags: [incident.service, incident.environment, incident.severity],
        details: { id: incident.id, status: incident.status },
      });
    } else if (provider === 'slack') {
      body = JSON.stringify({
        text: `[${incident.severity.toUpperCase()}] ${incident.title} (${incident.service}/${incident.environment}) — ${incident.status}`,
        attachments: [
          {
            fallback: incident.title,
            fields: [
              { title: 'Status', value: incident.status, short: true },
              { title: 'Service', value: incident.service, short: true },
              { title: 'Environment', value: incident.environment, short: true },
              { title: 'Severity', value: incident.severity, short: true },
            ],
          },
        ],
      });
    } else {
      body = JSON.stringify({
        type: `incident.${event.type}`,
        incident: {
          id: incident.id,
          title: incident.title,
          severity: incident.severity,
          status: incident.status,
          service: incident.service,
          environment: incident.environment,
          assignedTo: incident.assignedTo,
          createdAt: incident.createdAt,
          resolvedAt: incident.resolvedAt,
        },
      });
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.secret && provider === 'opsgenie') {
      headers.authorization = `GeniKey ${this.secret}`;
    }
    if (this.secret && provider === 'webhook') {
      headers['x-incidentdeck-signature'] = crypto
        .createHmac('sha256', this.secret)
        .update(body)
        .digest('hex');
    }
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(() => undefined);
      if (!response.ok) {
        this.logger.warn(
          { event: 'webhook_delivery_failed', status: response.status, type: event.type },
          'Incident webhook returned a non-2xx status',
        );
      }
    } catch (error) {
      this.logger.warn(
        { err: error, event: 'webhook_delivery_failed', type: event.type },
        'Incident webhook delivery failed',
      );
    }
  }
}

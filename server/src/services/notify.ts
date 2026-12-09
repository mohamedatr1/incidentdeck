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
  ) {}

  async notify(event: IncidentEventNotification): Promise<void> {
    const url = this.getWebhookUrl().trim();
    if (!url) return;
    const body = JSON.stringify({
      type: `incident.${event.type}`,
      incident: {
        id: event.incident.id,
        title: event.incident.title,
        severity: event.incident.severity,
        status: event.incident.status,
        service: event.incident.service,
        environment: event.incident.environment,
        assignedTo: event.incident.assignedTo,
        createdAt: event.incident.createdAt,
        resolvedAt: event.incident.resolvedAt,
      },
    });
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.secret) {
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

import { useEffect } from 'react';
import type { EventRecord } from '../types';
import { formatDateTime, shortId, timeAgo } from '../lib/format';
import { SeverityBadge } from './ui';
import { Icon } from './Icon';
import { useToast } from '../context/ToastContext';

export function EventDrawer({ event, onClose }: { event: EventRecord; onClose(): void }) {
  const { toast } = useToast();

  useEffect(() => {
    const handler = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [onClose]);

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value);
      toast({ title: 'Copied to clipboard', tone: 'success' });
    } catch {
      toast({ title: 'Clipboard unavailable', message: value, tone: 'error' });
    }
  }

  return (
    <div className="drawer-layer" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Event detail">
        <header className="drawer-head">
          <div>
            <span className="eyebrow">EVENT RECORD</span>
            <h2>{event.eventType}</h2>
            <div className="drawer-sub">
              <SeverityBadge severity={event.severity} />
              <span className="mono">{event.service}</span>
              <span className="dot-sep" />
              <span>{event.environment}</span>
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close event detail">
            <Icon name="close" size={17} />
          </button>
        </header>
        <div className="drawer-body">
          <section>
            <h3 className="section-label">Message</h3>
            <p className="event-message">{event.message}</p>
          </section>

          <section className="fact-grid">
            <div>
              <span className="fact-label">Occurred</span>
              <strong>{formatDateTime(event.occurredAt)}</strong>
              <span className="muted">{timeAgo(event.occurredAt)}</span>
            </div>
            <div>
              <span className="fact-label">Received</span>
              <strong>{formatDateTime(event.receivedAt)}</strong>
              <span className="muted">{timeAgo(event.receivedAt)}</span>
            </div>
            <div>
              <span className="fact-label">Severity</span>
              <strong className="capitalize">{event.severity}</strong>
            </div>
            <div>
              <span className="fact-label">Event ID</span>
              <strong className="mono">{shortId(event.id)}</strong>
            </div>
          </section>

          <section>
            <div className="section-label-row">
              <h3 className="section-label">Idempotency key</h3>
              <button type="button" className="icon-button" onClick={() => void copy(event.idempotencyKey)} aria-label="Copy idempotency key">
                <Icon name="copy" size={14} />
              </button>
            </div>
            <code className="code-block">{event.idempotencyKey}</code>
          </section>

          <section>
            <div className="section-label-row">
              <h3 className="section-label">Metadata</h3>
              {event.metadata ? (
                <button type="button" className="icon-button" onClick={() => void copy(JSON.stringify(event.metadata, null, 2))} aria-label="Copy metadata">
                  <Icon name="copy" size={14} />
                </button>
              ) : null}
            </div>
            {event.metadata ? (
              <pre className="json-block">{JSON.stringify(event.metadata, null, 2)}</pre>
            ) : (
              <p className="muted">No metadata attached to this event.</p>
            )}
          </section>

          <section className="drawer-raw">
            <span className="fact-label">Full record ID</span>
            <code>{event.id}</code>
          </section>
        </div>
      </aside>
    </div>
  );
}

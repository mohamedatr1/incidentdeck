import { Icon } from './Icon';

export function EventVolumeChart({
  data,
}: {
  data: Array<{ hour: string; count: number }>;
}) {
  const max = Math.max(1, ...data.map((point) => point.count));
  const total = data.reduce((sum, point) => sum + point.count, 0);
  const peak = data.reduce(
    (best, point) => (point.count > best.count ? point : best),
    data[0] ?? { hour: '', count: 0 },
  );

  return (
    <div className="volume-chart-wrap">
      <div className="chart-summary">
        <div>
          <strong>{total.toLocaleString()}</strong>
          <span>events · last 24 hours</span>
        </div>
        <div className="chart-peak">
          <Icon name="activity" size={14} />
          peak {peak.count} at {peak.hour ? `${peak.hour.slice(11, 16)}Z` : '—'}
        </div>
      </div>
      <div className="volume-chart" role="img" aria-label={`Event volume for the last 24 hours, peak ${peak.count}`}>
        <div className="chart-grid" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
        <div className="chart-bars">
          {data.map((point, index) => (
            <div
              className="chart-bar-col"
              key={point.hour}
              title={`${point.hour.slice(11, 16)}Z · ${point.count} events`}
            >
              <div
                className={`chart-bar${point.count === 0 ? ' chart-bar-empty' : ''}${
                  index === data.length - 1 ? ' chart-bar-current' : ''
                }`}
                style={{ height: `${Math.max(point.count === 0 ? 2 : 6, (point.count / max) * 100)}%` }}
              />
            </div>
          ))}
        </div>
      </div>
      <div className="chart-axis" aria-hidden="true">
        <span>{data[0]?.hour.slice(11, 16) ?? ''}Z</span>
        <span>{data[8]?.hour.slice(11, 16) ?? ''}Z</span>
        <span>{data[16]?.hour.slice(11, 16) ?? ''}Z</span>
        <span>now</span>
      </div>
    </div>
  );
}

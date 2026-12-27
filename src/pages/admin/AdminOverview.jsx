import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/endpoints';
import { Async, Badge, PageHeader } from '../../components/ui';
import { Icon } from '../../components/Icons';
import { useAsync } from '../../utils/hooks';

function formatShortDay(isoDate) {
  if (!isoDate) return '';
  const parts = String(isoDate).split('-');
  if (parts.length !== 3) return isoDate;
  const d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2])));
  if (Number.isNaN(d.getTime())) return isoDate;
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}

const countOf = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function ActivityTrendChart({ series }) {
  const [activeIdx, setActiveIdx] = useState(null);

  const safeSeries = Array.isArray(series) ? series : [];
  const maxVal = useMemo(() => {
    let m = 0;
    for (const row of safeSeries) {
      m = Math.max(m, row.logins || 0, row.uploads || 0, row.securityEvents || 0);
    }
    return Math.max(m, 4);
  }, [safeSeries]);

  const yMax = Math.ceil(maxVal / 2) * 2;
  const yTicks = [0, Math.round(yMax / 2), yMax];

  const width = 680;
  const height = 228;
  const padLeft = 36;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 34;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;
  const count = Math.max(safeSeries.length, 1);
  const slotW = plotW / count;
  const groupW = Math.min(slotW * 0.72, 34);
  const barGap = 2;
  const barW = Math.max(3, (groupW - barGap * 2) / 3);
  const labelEvery = count > 10 ? 2 : 1;

  const focused = activeIdx != null ? safeSeries[activeIdx] : safeSeries[safeSeries.length - 1];

  return (
    <div className="analytics-chart">
      <div className="analytics-chart__head">
        <div className="analytics-legend" aria-label="Chart legend">
          <span className="analytics-legend__item">
            <span className="analytics-swatch analytics-swatch--logins" aria-hidden="true" />
            Sign-ins
          </span>
          <span className="analytics-legend__item">
            <span className="analytics-swatch analytics-swatch--uploads" aria-hidden="true" />
            Uploads
          </span>
          <span className="analytics-legend__item">
            <span className="analytics-swatch analytics-swatch--security" aria-hidden="true" />
            Security events
          </span>
        </div>

        {focused && (
          <div className="analytics-readout tabular" aria-live="polite">
            <strong>{formatShortDay(focused.date)}</strong>
            <span>{countOf(focused.logins, 'sign-in')}</span>
            <span>{countOf(focused.uploads, 'upload')}</span>
            <span>{focused.securityEvents} security</span>
            {focused.failedEvents > 0 && (
              <span className="analytics-readout__fail">{focused.failedEvents} failed</span>
            )}
          </div>
        )}
      </div>

      <svg
        className="analytics-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Daily activity chart over ${safeSeries.length} days`}
      >
        {yTicks.map((tick) => {
          const y = padTop + plotH - (tick / yMax) * plotH;
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                className="analytics-gridline"
              />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" className="analytics-axis-label">
                {tick}
              </text>
            </g>
          );
        })}

        {safeSeries.map((row, idx) => {
          const xCenter = padLeft + idx * slotW + slotW / 2;
          const xStart = xCenter - groupW / 2;
          const hLogin = ((row.logins || 0) / yMax) * plotH;
          const hUpload = ((row.uploads || 0) / yMax) * plotH;
          const hSec = ((row.securityEvents || 0) / yMax) * plotH;
          const isSelected = activeIdx === idx;
          const showLabel = idx % labelEvery === 0 || idx === safeSeries.length - 1;

          return (
            <g
              key={row.date}
              className={`analytics-slot${isSelected ? ' is-active' : ''}`}
              tabIndex={0}
              role="button"
              aria-label={`${formatShortDay(row.date)}: ${countOf(row.logins, 'sign-in')}, ${countOf(row.uploads, 'upload')}, ${countOf(row.securityEvents, 'security event')}`}
              onMouseEnter={() => setActiveIdx(idx)}
              onFocus={() => setActiveIdx(idx)}
              onMouseLeave={() => setActiveIdx(null)}
            >
              <rect
                x={padLeft + idx * slotW + 1}
                y={padTop}
                width={Math.max(slotW - 2, 4)}
                height={plotH}
                className="analytics-slot-bg"
                rx="4"
              />
              <rect
                x={xStart}
                y={padTop + plotH - hLogin}
                width={barW}
                height={Math.max(hLogin, row.logins > 0 ? 2 : 0)}
                className="analytics-bar analytics-bar--logins"
                rx="2"
              />
              <rect
                x={xStart + barW + barGap}
                y={padTop + plotH - hUpload}
                width={barW}
                height={Math.max(hUpload, row.uploads > 0 ? 2 : 0)}
                className="analytics-bar analytics-bar--uploads"
                rx="2"
              />
              <rect
                x={xStart + (barW + barGap) * 2}
                y={padTop + plotH - hSec}
                width={barW}
                height={Math.max(hSec, row.securityEvents > 0 ? 2 : 0)}
                className="analytics-bar analytics-bar--security"
                rx="2"
              />
              {showLabel && (
                <text
                  x={xCenter}
                  y={height - 10}
                  textAnchor="middle"
                  className="analytics-axis-label"
                >
                  {formatShortDay(row.date)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function HorizontalBarList({ rows, emptyText }) {
  const max = useMemo(
    () => Math.max(1, ...(rows ?? []).map((r) => Number(r.count) || 0)),
    [rows],
  );
  const total = useMemo(
    () => (rows ?? []).reduce((sum, r) => sum + (Number(r.count) || 0), 0),
    [rows],
  );

  if (!rows || rows.length === 0) {
    return <p className="muted-note">{emptyText}</p>;
  }

  return (
    <ul className="hbar-list">
      {rows.map((row) => {
        const count = Number(row.count) || 0;
        const pct = Math.round((count / max) * 100);
        const share = total > 0 ? Math.round((count / total) * 100) : 0;
        return (
          <li key={row.label} className="hbar-row">
            <div className="hbar-row__top">
              <span className="hbar-row__label">{row.label}</span>
              <span className="hbar-row__val tabular">
                <strong>{count}</strong>
                <span className="hbar-row__pct">{share}%</span>
              </span>
            </div>
            <div className="hbar-track" aria-hidden="true">
              <div
                className={`hbar-fill${row.tone ? ` hbar-fill--${row.tone}` : ''}`}
                style={{ width: `${count > 0 ? Math.max(pct, 3) : 0}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export default function AdminOverview() {
  const [days, setDays] = useState(14);
  const analytics = useAsync(() => api.getAdminAnalytics(days), [days]);

  return (
    <>
      <PageHeader title="Overview">
        <div className="seg" role="group" aria-label="Analytics range">
          <button
            type="button"
            className={`seg__btn${days === 7 ? ' is-on' : ''}`}
            aria-pressed={days === 7}
            onClick={() => setDays(7)}
          >
            7 days
          </button>
          <button
            type="button"
            className={`seg__btn${days === 14 ? ' is-on' : ''}`}
            aria-pressed={days === 14}
            onClick={() => setDays(14)}
          >
            14 days
          </button>
        </div>
      </PageHeader>

      <Async state={analytics}>
        {(data) => {
          const totals = data?.totals ?? {};
          const breakdown = data?.eventBreakdown ?? {};
          const daily = data?.dailySeries ?? [];
          const departments = data?.departmentDistribution ?? [];

          const signInTotal = totals.totalLogins ?? daily.reduce((sum, r) => sum + (r.logins || 0), 0);
          const failedLogins = totals.failedLogins ?? 0;
          const uploadTotal = totals.documentUploads ?? daily.reduce((sum, r) => sum + (r.uploads || 0), 0);

          const eventRows = [
            { label: 'Accounts', count: breakdown.accounts ?? 0, tone: 'primary' },
            { label: 'Sign-ins', count: breakdown.signIns ?? 0, tone: 'primary' },
            { label: 'Folders & files', count: breakdown.documents ?? 0, tone: 'teal' },
            { label: 'Permissions', count: breakdown.permissions ?? 0, tone: 'neutral' },
            { label: 'Key & security', count: breakdown.security ?? 0, tone: 'warn' },
          ];

          const deptRows = departments.map((d) => ({
            label: d.department || 'Unassigned',
            count: d.count ?? 0,
            tone: 'primary',
          }));

          return (
            <>
              <section className="metric-strip" aria-label="Hospital administration summary">
                <div className="metric-cell metric-cell--static">
                  <span className="metric-cell__label">Active accounts</span>
                  <strong className="metric-cell__val tabular">{totals.activeAccounts ?? 0}</strong>
                  <span className="metric-cell__sub tabular">
                    {totals.disabledAccounts ?? 0} disabled · {totals.totalAccounts ?? 0} total
                  </span>
                </div>
                <div className="metric-cell metric-cell--static">
                  <span className="metric-cell__label">Sign-ins ({days}d)</span>
                  <strong className="metric-cell__val tabular">{signInTotal}</strong>
                  <span className="metric-cell__sub tabular">
                    {failedLogins} failed {failedLogins === 1 ? 'attempt' : 'attempts'}
                  </span>
                </div>
                <div className="metric-cell metric-cell--static">
                  <span className="metric-cell__label">Document uploads ({days}d)</span>
                  <strong className="metric-cell__val tabular">{uploadTotal}</strong>
                  <span className="metric-cell__sub tabular">
                    {totals.staffAccounts ?? 0} staff · {totals.adminAccounts ?? 0} admin accounts
                  </span>
                </div>
                <div className={`metric-cell metric-cell--static${(totals.compromiseIncidents ?? 0) > 0 ? ' metric-cell--danger' : ''}`}>
                  <span className="metric-cell__label">Compromise incidents ({days}d)</span>
                  <strong className="metric-cell__val tabular">{totals.compromiseIncidents ?? 0}</strong>
                  <span className="metric-cell__sub tabular">
                    {totals.activeRotations ?? 0} active · {totals.completedRotations ?? 0} completed rotations
                  </span>
                </div>
              </section>

              <div className="analytics-grid">
                <section className="worklist-panel analytics-card analytics-card--wide" aria-label="System activity trend">
                  <header className="panel-head">
                    <h2>System activity ({days} days)</h2>
                  </header>
                  <div className="analytics-card__body">
                    <ActivityTrendChart series={daily} />
                  </div>
                </section>

                <section className="worklist-panel analytics-card" aria-label="Event distribution">
                  <header className="panel-head">
                    <h2>Event distribution</h2>
                    <Link className="linkbtn linkbtn--compact" to="/admin/audit">
                      Audit log
                    </Link>
                  </header>
                  <div className="analytics-card__body">
                    <HorizontalBarList rows={eventRows} emptyText="No recorded events in this window." />
                  </div>
                </section>

                <section className="worklist-panel analytics-card" aria-label="Accounts by department">
                  <header className="panel-head">
                    <h2>Accounts by department</h2>
                    <Link className="linkbtn linkbtn--compact" to="/admin/accounts">
                      All accounts
                    </Link>
                  </header>
                  <div className="analytics-card__body">
                    <HorizontalBarList rows={deptRows} emptyText="No department data available." />
                  </div>
                </section>

                <section className="worklist-panel analytics-card" aria-label="Administration shortcuts">
                  <header className="panel-head">
                    <h2>Administration</h2>
                  </header>
                  <div className="analytics-card__body">
                    <div className="admin-quick-links">
                      <Link className="admin-quick-link" to="/admin/accounts">
                        <Icon name="users" size={16} />
                        <span className="admin-quick-link__copy">
                          <strong>Manage hospital accounts</strong>
                          <span>{totals.activeAccounts ?? 0} active · {totals.disabledAccounts ?? 0} disabled</span>
                        </span>
                        <Icon name="chevron-right" size={14} />
                      </Link>
                      <Link className="admin-quick-link" to="/admin/audit">
                        <Icon name="clock" size={16} />
                        <span className="admin-quick-link__copy">
                          <strong>Review audit log</strong>
                          <span>System events and access history</span>
                        </span>
                        <Icon name="chevron-right" size={14} />
                      </Link>
                      <Link className="admin-quick-link" to="/admin/security">
                        <Icon name="shield" size={16} />
                        <span className="admin-quick-link__copy">
                          <strong>Security &amp; key incidents</strong>
                          <span>
                            {totals.completedRotations ?? 0} completed rotations
                            {(totals.activeRotations ?? 0) > 0 ? ` · ${totals.activeRotations} in progress` : ''}
                          </span>
                        </span>
                        {(totals.compromiseIncidents ?? 0) > 0 && (
                          <Badge tone="danger">{totals.compromiseIncidents}</Badge>
                        )}
                        <Icon name="chevron-right" size={14} />
                      </Link>
                    </div>
                  </div>
                </section>
              </div>
            </>
          );
        }}
      </Async>
    </>
  );
}

import { BarChart3, Table2 } from 'lucide-react'
import { useState } from 'react'
import { axisDays, bucketDaily, DAILY_METRICS, formatCount, formatDay, niceMax, STAT_RANGES } from './admin-stats.js'

function StatTile({ label, value, detail }) {
  return (
    <div className="stat-tile">
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {detail && <span className="stat-detail">{detail}</span>}
    </div>
  )
}

function DailyChart({ daily: days, metric }) {
  const [hovered, setHovered] = useState(null)
  const { unit, buckets: daily } = bucketDaily(days)
  const when = entry => (unit === 'week' ? `the week of ${formatDay(entry.day, { withYear: true })}` : formatDay(entry.day, { withYear: true }))
  const [showTable, setShowTable] = useState(false)
  const values = daily.map(entry => entry[metric.key])
  const max = niceMax(Math.max(0, ...values))
  const total = values.reduce((sum, value) => sum + value, 0)
  const labelDays = new Set(axisDays(daily))
  const active = hovered === null ? null : daily[hovered]

  return (
    <div className="daily-chart">
      <div className="chart-caption">
        <span>{metric.label} per {unit} (UTC) · {formatCount(total)} in total</span>
        <button className="chart-view-toggle" type="button" onClick={() => setShowTable(shown => !shown)} aria-pressed={showTable}>
          {showTable ? <><BarChart3 size={12} /> Chart</> : <><Table2 size={12} /> Table</>}
        </button>
      </div>
      {showTable ? (
        <div className="chart-table-wrap">
          <table className="admin-table chart-table">
            <thead><tr><th>{unit === 'week' ? 'Week of' : 'Day'}</th><th>{metric.label}</th></tr></thead>
            <tbody>{daily.map(entry => <tr key={entry.day}><td>{formatDay(entry.day, { withYear: true })}</td><td>{formatCount(entry[metric.key])}</td></tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div className="column-plot" onMouseLeave={() => setHovered(null)}>
          <div className="column-tooltip" aria-live="polite">
            {active ? <><strong>{formatCount(active[metric.key])}</strong> {metric.unit} in {when(active)}</> : `Hover a ${unit} for its count`}
          </div>
          <div className="column-area">
            {[1, 0.5, 0].map(fraction => (
              <div key={fraction} className="column-grid" style={{ bottom: `${fraction * 100}%` }}>
                <span>{formatCount(max * fraction)}</span>
              </div>
            ))}
            <div className="column-bars">
              {daily.map((entry, index) => (
                <div key={entry.day} className={`column-slot ${hovered === index ? 'hovered' : ''}`}
                  onMouseEnter={() => setHovered(index)} title={`${formatDay(entry.day)}: ${formatCount(entry[metric.key])} ${metric.unit}`}>
                  <div className="column-bar" style={{ height: `${(entry[metric.key] / max) * 100}%` }} />
                </div>
              ))}
            </div>
          </div>
          <div className="column-axis">
            {daily.map(entry => <span key={entry.day}>{labelDays.has(entry.day) ? formatDay(entry.day) : ''}</span>)}
          </div>
        </div>
      )}
    </div>
  )
}

function RankedBars({ title, rows, empty = 'Nothing recorded yet.' }) {
  const max = Math.max(1, ...rows.map(row => row.count))
  return (
    <section className="ranked-card" aria-label={title}>
      <h3>{title}</h3>
      {rows.length === 0 ? <p className="admin-subtle">{empty}</p> : (
        <ol className="ranked-bars">
          {rows.map(row => (
            <li key={row.key} title={`${row.note ? `${row.note}: ` : ''}${row.label} — ${formatCount(row.count)}`}>
              <span className="ranked-label">{row.note && <em className="ranked-note">{row.note}</em>}{row.label}</span>
              <span className="ranked-track">
                <span className="ranked-bar" style={{ width: `calc((100% - 48px) * ${row.count / max})` }} />
                <span className="ranked-value">{formatCount(row.count)}</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

export default function AdminStats({ stats, days, onDaysChange, loading }) {
  const [metricKey, setMetricKey] = useState('connects')
  const metric = DAILY_METRICS.find(entry => entry.key === metricKey)
  if (!stats) return null
  const { totals } = stats

  return (
    <section className="admin-section panel" aria-labelledby="admin-stats">
      <div className="admin-section-heading stats-heading">
        <div><span className="panel-kicker">ACTIVITY</span><h2 id="admin-stats">Stats</h2></div>
        <div className="stats-filters" role="group" aria-label="Time range">
          {STAT_RANGES.map(range => (
            <button key={range} type="button" className={range === days ? 'selected' : ''} aria-pressed={range === days}
              disabled={loading} onClick={() => onDaysChange(range)}>{range === 365 ? '1 year' : `${range} days`}</button>
          ))}
        </div>
      </div>
      <div className="stat-tiles">
        <StatTile label="Active users" value={formatCount(stats.users.active)} detail={`of ${formatCount(stats.users.total)} · ${formatCount(stats.users.blocked)} blocked`} />
        <StatTile label="Bots online" value={formatCount(stats.bots.online)} detail={`of ${formatCount(stats.bots.total)} · ${formatCount(stats.bots.blocked)} blocked`} />
        <StatTile label="Connections" value={formatCount(totals.connect)} />
        <StatTile label="Kicks · disconnects" value={`${formatCount(totals.kick)} · ${formatCount(totals.disconnect)}`} />
        <StatTile label="Deaths" value={formatCount(totals.death)} />
        <StatTile label="Sign-in failures" value={formatCount(totals.auth_failure)} />
      </div>
      <div className="metric-switch" role="group" aria-label="Daily measure">
        {DAILY_METRICS.map(entry => (
          <button key={entry.key} type="button" className={entry.key === metricKey ? 'selected' : ''} aria-pressed={entry.key === metricKey}
            onClick={() => setMetricKey(entry.key)}>{entry.label}</button>
        ))}
      </div>
      <DailyChart daily={stats.daily} metric={metric} />
      <div className="ranked-grid">
        <RankedBars title="Top servers" rows={stats.servers.map(row => ({ key: `${row.host}:${row.port}`, label: `${row.host}:${row.port}`, count: row.count }))} />
        <RankedBars title="Commands" rows={stats.commands.map(row => ({ key: row.name, label: row.name, count: row.count }))} />
        <RankedBars title="Most-sent command lines" rows={stats.commandLines.map(row => ({ key: row.text, label: row.text, count: row.count }))} />
        <RankedBars title="Kick and disconnect reasons" rows={stats.disconnectReasons.map(row => ({
          key: `${row.type}:${row.reason}`, label: row.reason, note: row.type === 'kick' ? 'Kick' : 'Disconnect', count: row.count
        }))} />
        <RankedBars title="Microsoft sign-in failures" rows={stats.authFailures.map(row => ({ key: row.error, label: row.error, count: row.count }))} />
        <RankedBars title="Bots per user" rows={stats.botsPerUser.map(row => ({ key: row.userId, label: row.email, count: row.count }))} empty="No bots yet." />
      </div>
    </section>
  )
}

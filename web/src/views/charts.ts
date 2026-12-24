/**
 * Bar charts as server-made SVG. Sizes are SVG attributes, not style attributes, which
 * the security policy refuses. One series, so one colour and no legend.
 */

import { html, type Html } from './html.ts'
import { formatDay, formatUsd, LOCALE } from './format.ts'

const HEIGHT = 160
/** Over this many days, one column is a week. */
const MAX_DAY_COLUMNS = 120

export interface DayCost {
  date: string
  cost: number
}

function weeks(days: DayCost[]): DayCost[] {
  const out: DayCost[] = []
  // Counted back from the newest day, so that the last column is a whole week.
  for (let end = days.length; end > 0; end -= 7) {
    const part = days.slice(Math.max(end - 7, 0), end)
    out.unshift({ date: part[0].date, cost: part.reduce((sum, day) => sum + day.cost, 0) })
  }
  return out
}

/** The next of 1, 2 or 5 times a power of ten, for the top of the scale. */
export function niceMax(value: number): number {
  if (value <= 0) return 1
  const power = 10 ** Math.floor(Math.log10(value))
  return [1, 2, 2.5, 5, 10].map(step => step * power).find(step => step >= value)!
}

const axisUsd = (value: number) => '$' + value.toLocaleString(LOCALE, { maximumFractionDigits: 2 })
const at = (value: number) => `${Number(value.toFixed(3))}%`

export function costColumns(days: DayCost[]): Html {
  const weekly = days.length > MAX_DAY_COLUMNS
  const columns = weekly ? weeks(days) : days
  const max = niceMax(Math.max(...columns.map(column => column.cost), 0))
  const slot = 100 / columns.length
  const width = columns.length <= 10 ? 24 : columns.length <= 31 ? 8 : columns.length <= 60 ? 4 : 2
  const top = columns.reduce((best, column) => (column.cost > best.cost ? column : best), columns[0])
  const name = (column: DayCost) => (weekly ? `Week from ${formatDay(LOCALE, column.date)}` : formatDay(LOCALE, column.date))
  const summary = `Cost by ${weekly ? 'week' : 'day'}. Highest: ${name(top)}, ${formatUsd(LOCALE, top.cost)}.`

  return html`<figure class="columns">
    <div class="plot">
      <div class="scale" aria-hidden="true"><span>${axisUsd(max)}</span><span>${axisUsd(max / 2)}</span><span>$0</span></div>
      <svg width="100%" height="${HEIGHT}" role="img" aria-label="${summary}">
        ${[0.5, HEIGHT / 2, HEIGHT - 0.5].map(y => html`<line class="grid" x1="0" x2="100%" y1="${y}" y2="${y}"/>`)}
        ${columns.map((column, i) => {
          const height = column.cost > 0 ? Math.max((column.cost / max) * HEIGHT, 2) : 0
          // Drawn past the bottom edge, so that only the top corners are round.
          return html`<g><title>${name(column)}: ${formatUsd(LOCALE, column.cost)}</title>
            <rect class="hit" x="${at(i * slot)}" y="0" width="${at(slot)}" height="${HEIGHT}"/>
            ${height ? html`<rect class="bar" x="${at((i + 0.5) * slot)}" y="${Number((HEIGHT - height).toFixed(2))}" width="${width}" height="${Number((height + 4).toFixed(2))}" rx="${Math.min(width / 2, 4)}" transform="translate(${-width / 2} 0)"/>` : ''}
          </g>`
        })}
      </svg>
    </div>
    <figcaption aria-hidden="true">
      <span>${formatDay(LOCALE, columns[0].date)}</span>
      ${columns.length > 2 ? html`<span>${formatDay(LOCALE, columns[Math.floor(columns.length / 2)].date)}</span>` : ''}
      ${columns.length > 1 ? html`<span>${formatDay(LOCALE, columns[columns.length - 1].date)}</span>` : ''}
    </figcaption>
  </figure>`
}

export interface RankedRow {
  label: string
  detail?: string
  cost: number
  /** What the amount is made up of. */
  parts?: Array<{ label: string; cost: number }>
}

/** Ranked bars, each with its amount beside it. */
export function rankedBars(rows: RankedRow[]): Html {
  const max = Math.max(...rows.map(row => row.cost), 0)
  return html`<ul class="ranked">${rows.map(row => {
    const percent = max > 0 ? (row.cost / max) * 100 : 0
    return html`<li>
      <div class="line"><span class="label">${row.label}</span><span class="value">${formatUsd(LOCALE, row.cost)}</span></div>
      ${row.detail ? html`<div class="detail">${row.detail}</div>` : ''}
      <svg width="100%" height="8" aria-hidden="true" focusable="false">
        <rect class="track" x="0" y="0" width="100%" height="8" rx="2"/>
        ${percent > 0 ? html`<rect class="bar" x="-4" y="0" width="${at(percent)}" height="8" rx="4" transform="translate(4 0)"/><rect class="bar" x="0" y="0" width="4" height="8"/>` : ''}
      </svg>
      ${row.parts ? html`<ul class="parts">${row.parts.map(part => html`<li><span>${part.label}</span><span>${formatUsd(LOCALE, part.cost)}</span></li>`)}</ul>` : ''}
    </li>`
  })}</ul>`
}

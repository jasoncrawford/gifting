import type { CSSProperties } from 'react'
import { Link } from 'react-router-dom'
import { daysLabel, formatDay } from '../lib/days'
import type { EventSummary } from '../lib/events'
import { paperFor, ribbonFor } from '../lib/paper'
import { Paper } from './Paper'
import './Present.css'

// Sizes repeat down the row, so a few presents look like a stack of different boxes.
const SIZES = [
  { height: 440, flex: '1.5 1 380px', tilt: -2 },
  { height: 340, flex: '1 1 280px', tilt: 1.5 },
  { height: 280, flex: '1 1 280px', tilt: -1 },
]

// An upcoming event as a wrapped present, with its name, date and days to go.
export function Present({ event, index }: { event: EventSummary; index: number }) {
  const size = SIZES[index % SIZES.length]
  const { ribbon, knot } = ribbonFor(event.id)
  const style = { '--ribbon-fill': ribbon, '--knot-fill': knot, '--tilt': `${size.tilt}deg`, height: size.height, flex: size.flex } as CSSProperties
  return (
    <Link to={`/events/${event.id}`} className="present" style={style}>
      <svg className="present-bow" aria-hidden="true" width="150" height="88" viewBox="0 0 120 70">
        <path d="M60 42C40 4 4 4 10 30c3 18 30 18 50 12z" fill="var(--ribbon-fill)" />
        <path d="M60 42c20-38 56-38 50-12-3 18-30 18-50 12z" fill="var(--ribbon-fill)" />
        <rect x="49" y="30" width="22" height="22" rx="7" fill="var(--knot-fill)" />
      </svg>
      <Paper pattern={paperFor(event.kind)} className="present-paper">
        <span className="present-ribbon" aria-hidden="true" />
      </Paper>
      {event.image && <img className="present-photo" src={event.image} alt="" />}
      <span className="present-tag">
        <h3>{event.title}</h3>
        <span className="present-date">{formatDay(event.date)}</span>
        <span className="present-days">{daysLabel(event.date)}</span>
      </span>
    </Link>
  )
}

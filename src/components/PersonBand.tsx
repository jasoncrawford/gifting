import type { CSSProperties } from 'react'
import { paperForId, ribbonFor } from '../lib/paper'
import type { PersonRef } from '../lib/events'
import { useNames } from '../lib/names'
import { Avatar } from './Avatar'
import { Paper } from './Paper'
import './PersonBand.css'

// The top of a list: a band of the person's wrapping paper, with their photo and name on a tag.
export function PersonBand({ person, headingId }: { person: PersonRef; headingId?: string }) {
  const label = useNames()
  const style = { '--card-ribbon': ribbonFor(person.id).ribbon } as CSSProperties
  return (
    <Paper pattern={paperForId(person.id)} tonal className="person-band">
      <span className="person-band-ribbon" style={style} aria-hidden="true" />
      <div className="person-band-inner">
        <div className="person-band-name">
          <Avatar person={person} size={30} />
          {headingId ? <h3 id={headingId}>{label(person)}</h3> : <span>{label(person)}</span>}
        </div>
      </div>
    </Paper>
  )
}

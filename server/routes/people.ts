import { Hono } from 'hono'
import { requireViewer } from '../auth/session.js'
import { suggestOccasions } from '../calendar/occasions.js'
import { today } from '../calendar/dates.js'
import { now } from '../clock.js'
import { Event } from '../models/event.js'
import { Person } from '../models/person.js'

export const peopleRoutes = new Hono()

// What anyone on an event may see of a person. Never an email address.
export type PersonRef = { id: string; name: string; photoUrl: string | null }
export const personRef = (p: Person): PersonRef => ({ id: p.id, name: p.name, photoUrl: p.photoUrl })

// People the viewer shares an event with, for autocomplete. A contact is added to a
// new event by id, which is accepted only for people on this list.
peopleRoutes.get('/contacts', async (c) => {
  const viewer = await requireViewer(c)
  const contacts = await Person.contactsOf(viewer.id)
  return c.json({ contacts: contacts.map((p) => ({ personId: p.id, name: p.name, emailKnown: p.email !== null })) })
})

peopleRoutes.get('/suggestions', async (c) => {
  const viewer = await requireViewer(c)
  return c.json({ suggestions: suggestOccasions(await Event.kindsFor(viewer.id), today(now())) })
})

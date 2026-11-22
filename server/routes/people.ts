import { Hono } from 'hono'
import { requireViewer } from '../auth/session.js'
import { suggestOccasions } from '../../shared/calendar/occasions.js'
import { today } from '../../shared/calendar/dates.js'
import { now } from '../clock.js'
import { Event } from '../models/event.js'
import { Person } from '../models/person.js'

export const peopleRoutes = new Hono()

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

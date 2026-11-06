import { addDays, today } from '../../shared/calendar/dates.js'
import { sql } from '../../server/db.js'
import { clearTestMail } from '../../server/email/mailer.js'

// A family planning a few occasions, for trying the app by hand. Addresses use a domain that can't
// receive mail, and mail goes to a local folder anyway.
const PEOPLE = {
  sam: { name: 'Sam', email: 'sam@example.test' },
  priya: { name: 'Priya', email: 'priya@example.test' },
  ruth: { name: 'Ruth', email: 'ruth@example.test' },
  ben: { name: 'Ben', email: 'ben@example.test' },
  lena: { name: 'Lena', email: 'lena@example.test' },
  jo: { name: 'Jo', email: 'jo@example.test' },
  nora: { name: 'Nora', email: null },
} as const
type Key = keyof typeof PEOPLE

export const GUIDE: Record<string, string> = {
  Sam: 'Start here. Organizes Christmas, and gets gifts too, so some ideas are hidden from Sam.',
  Priya: 'The recipient view. Compare the boots idea with what Sam sees: no comments, no decision, and no scarf.',
  Ruth: 'Has said Yes to giving Priya the boots.',
  Ben: 'Nobody has suggested anything for Ben yet.',
  Lena: 'Another group member, for trying two people at once.',
  Jo: 'New here, with no events: the empty home page and creating a first event.',
}

type IdeaSeed = {
  for: Key
  by: Key
  title: string
  decision?: 'yes' | 'no'
  decidedBy?: Key
  givers?: Key[]
  withdrawn?: boolean
  comments?: [Key, string][]
}

const secondSunday = (year: number) => {
  const first = new Date(Date.UTC(year, 4, 1)).getUTCDay()
  return `${year}-05-${String(1 + ((7 - first) % 7) + 7).padStart(2, '0')}`
}

export async function resetDemo(): Promise<void> {
  await sql.begin(async (tx) => {
    // Otherwise each table the cascade reaches prints a notice.
    await tx`set local client_min_messages = warning`
    await tx`truncate table public.people, public.rate_limits restart identity cascade`
  })
  // A sign-in made earlier would otherwise be matched to the new person of the same address.
  await sql`delete from auth.users where email like '%@example.test'`
  await clearTestMail()

  const ids = {} as Record<Key, string>
  for (const key of Object.keys(PEOPLE) as Key[]) {
    const p = PEOPLE[key]
    const [row] = await sql`insert into public.people (name, email) values (${p.name}, ${p.email}) returning id`
    ids[key] = row.id
  }

  async function addEvent(spec: {
    title: string
    kind: string
    creator: Key
    recurrence?: object
    getsGifts: Key[]
    participates: Key[]
  }): Promise<string> {
    const [event] = await sql`
      insert into public.events (creator_id, title, kind, recurrence)
      values (${ids[spec.creator]}, ${spec.title}, ${spec.kind}, ${sql.json((spec.recurrence ?? { type: 'none' }) as never)})
      returning id`
    for (const key of new Set([...spec.getsGifts, ...spec.participates])) {
      await sql`
        insert into public.event_members (event_id, person_id, gets_gifts, participates)
        values (${event.id}, ${ids[key]}, ${spec.getsGifts.includes(key)}, ${spec.participates.includes(key)})`
    }
    return event.id
  }

  async function addOccurrence(eventId: string, date: string, ideas: IdeaSeed[], madeDaysAgo = 45): Promise<void> {
    const [occurrence] = await sql`
      insert into public.occurrences (event_id, date, created_at)
      values (${eventId}, ${date}, now() - make_interval(days => ${madeDaysAgo})) returning id`
    let position = 0
    for (const idea of ideas) {
      position += 1
      const own = idea.for === idea.by
      const [row] = await sql`
        insert into public.ideas (occurrence_id, recipient_id, suggested_by, title, email_subject, group_position,
                                  recipient_position, decision, decided_by, decided_at, withdrawn_at)
        values (${occurrence.id}, ${ids[idea.for]}, ${ids[idea.by]}, ${idea.title},
                ${`Idea for ${PEOPLE[idea.for].name}: ${idea.title}`}, ${position}, ${own ? position : null},
                ${idea.decision ?? 'considering'}, ${idea.decision ? ids[idea.decidedBy ?? idea.by] : null},
                ${idea.decision ? sql`now()` : null}, ${idea.withdrawn ? sql`now()` : null})
        returning id`
      for (const giver of idea.givers ?? []) {
        await sql`insert into public.idea_givers (idea_id, person_id) values (${row.id}, ${ids[giver]})`
      }
      const followers = new Set<Key>(own ? [] : [idea.by])
      let age = (idea.comments ?? []).length
      for (const [by, body] of idea.comments ?? []) {
        await sql`
          insert into public.comments (idea_id, author_id, body, created_at)
          values (${row.id}, ${ids[by]}, ${body}, now() - make_interval(days => ${age}))`
        age -= 1
        if (by !== idea.for) followers.add(by)
      }
      for (const key of followers) {
        await sql`insert into public.idea_subscriptions (idea_id, person_id, state) values (${row.id}, ${ids[key]}, 'on')`
      }
    }
  }

  const day = today(new Date())
  const year = Number(day.slice(0, 4))
  const christmasYear = day <= `${year}-12-25` ? year : year + 1
  const everyone: Key[] = ['sam', 'priya', 'ruth', 'ben', 'lena']

  const christmas = await addEvent({
    title: 'Christmas',
    kind: 'christmas',
    creator: 'sam',
    recurrence: { type: 'fixed', month: 12, day: 25 },
    getsGifts: [...everyone, 'nora'],
    participates: everyone,
  })
  await addOccurrence(
    christmas,
    `${christmasYear - 1}-12-25`,
    [{ for: 'priya', by: 'ruth', title: 'Stand mixer', decision: 'yes', givers: ['ruth'], comments: [['ruth', 'Got the red one.']] }],
    400,
  )
  await addOccurrence(christmas, `${christmasYear}-12-25`, [
    {
      for: 'priya',
      by: 'priya',
      title: 'Hiking boots, size 8',
      decision: 'yes',
      decidedBy: 'ruth',
      givers: ['ruth'],
      comments: [
        ['priya', 'The dark green ones if they still make them. My old pair finally split.'],
        ['ruth', "I'll get these. Found the dark green in an 8."],
        ['lena', '@Ruth perfect. I can add wool socks to go with them.'],
      ],
    },
    { for: 'priya', by: 'priya', title: 'Silk robe', withdrawn: true, comments: [['priya', 'Actually, I found one on sale.']] },
    {
      for: 'priya',
      by: 'sam',
      title: 'Wool scarf',
      comments: [
        ['sam', 'The grey one from that shop on Main Street?'],
        ['ben', 'Priya mentioned liking green more.'],
      ],
    },
    { for: 'priya', by: 'ben', title: 'Cooking class', decision: 'no', decidedBy: 'sam', comments: [['sam', 'Priya already did one this year.']] },
    { for: 'sam', by: 'sam', title: 'Pour-over kettle', comments: [['sam', 'The gooseneck kind, any color.']] },
    { for: 'sam', by: 'priya', title: 'Noise-cancelling headphones', comments: [['ruth', 'Could we all chip in on these?']] },
    { for: 'sam', by: 'ben', title: 'Bike lights', decision: 'yes', givers: ['ben', 'lena'] },
    { for: 'ruth', by: 'sam', title: 'Jigsaw puzzle' },
    { for: 'lena', by: 'lena', title: 'Trail running socks' },
    { for: 'nora', by: 'priya', title: 'Wooden dollhouse', comments: [['lena', 'Maybe the smaller one.']] },
  ])

  // Inside the 30 days before its date, and made well before that, so "Send reminders" has something to send.
  const birthday = await addEvent({
    title: "Nora's 5th birthday",
    kind: 'birthday',
    creator: 'priya',
    getsGifts: ['nora'],
    participates: everyone,
  })
  await addOccurrence(birthday, addDays(day, 25), [{ for: 'nora', by: 'ruth', title: 'Balance bike' }], 60)

  const mothersDay = day <= secondSunday(year) ? secondSunday(year) : secondSunday(year + 1)
  const mothers = await addEvent({
    title: "Mother's Day",
    kind: 'mothers_day',
    creator: 'sam',
    recurrence: { type: 'nth_weekday', month: 5, weekday: 0, n: 2 },
    getsGifts: ['priya', 'ruth'],
    participates: everyone,
  })
  await addOccurrence(mothers, mothersDay, [{ for: 'ruth', by: 'ben', title: 'Spa day' }])
}

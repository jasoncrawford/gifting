import { issueSession } from '../../../server/auth/session.js'
import { Person } from '../../../server/models/person.js'

// A real signed-in access token for a person, made by the email-link path
// (no stubs). Route tests send it as `authorization: Bearer <token>`.
export async function tokenFor(person: { id: string }): Promise<string> {
  const row = await Person.get(person.id)
  if (!row?.email) throw new Error('tokenFor needs a person with an email')
  return (await issueSession(row)).access_token
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

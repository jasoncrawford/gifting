import { env } from '../env.js'

export type SignalMessage = { topic: string; event: 'changed'; payload: { eventId: string; ideaId?: string } }
type Signaler = (messages: SignalMessage[]) => Promise<void>

// Broadcast REST API, private channels, with the service key.
const sendBroadcast: Signaler = async (messages) => {
  const res = await fetch(`${env.SUPABASE_URL}/realtime/v1/api/broadcast`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      apikey: env.SUPABASE_SERVICE_KEY,
      authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    },
    body: JSON.stringify({ messages: messages.map((m) => ({ ...m, private: true })) }),
  })
  if (!res.ok) throw new Error(`Realtime broadcast failed: ${res.status}`)
}

let signaler: Signaler = sendBroadcast

// Tests swap the sender. Call with no argument to restore the real one.
export function setSignalerForTest(fn?: Signaler): void {
  signaler = fn ?? sendBroadcast
}

export function sendSignals(messages: SignalMessage[]): Promise<void> {
  return messages.length === 0 ? Promise.resolve() : signaler(messages)
}

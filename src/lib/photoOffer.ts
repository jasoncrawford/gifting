// Someone who signs up directly is offered a photo when they first arrive from
// the emailed link. The signup page leaves this mark; the offer clears it.
const KEY = 'under-wraps:offer-photo'

export function markPhotoOffer(): void {
  try {
    localStorage.setItem(KEY, '1')
  } catch {
    // Storage can be blocked. The offer is a nicety; later prompts still ask.
  }
}

export function photoOfferPending(): boolean {
  try {
    return localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

export function clearPhotoOffer(): void {
  try {
    localStorage.removeItem(KEY)
  } catch {
    // Nothing to clear.
  }
}

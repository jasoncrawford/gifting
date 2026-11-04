// Someone who signs up directly is offered a photo when they first arrive from
// the emailed link. The signup page leaves their address here; the offer is made
// only to the person with that address, and clears it.
const KEY = 'under-wraps:offer-photo'

export function markPhotoOffer(email: string): void {
  try {
    localStorage.setItem(KEY, email.trim().toLowerCase())
  } catch {
    // Storage can be blocked. The offer is a nicety; later prompts still ask.
  }
}

export function photoOfferPending(email: string): boolean {
  try {
    return localStorage.getItem(KEY) === email.trim().toLowerCase()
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

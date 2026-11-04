// The routes' clock. Tests replace it to check expiries; logic below the routes
// takes `now` as a parameter.
let clock: () => Date = () => new Date()

export const now = (): Date => clock()

// Call with no argument to restore the real clock.
export function setClockForTest(fn?: () => Date): void {
  clock = fn ?? (() => new Date())
}

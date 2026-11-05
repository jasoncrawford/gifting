export type JobOptions = {
  // Epoch ms (Date.now()): no new work starts after it, and the rest is left for the next run.
  deadline?: number
  // Only these events. Without it a job covers them all.
  eventIds?: string[]
}

export type JobResult = { done: boolean } & Record<string, number | boolean>

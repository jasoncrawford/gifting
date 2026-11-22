import { sql, type Db } from '../db.js'

export class RateLimit {
  // Counts one hit on `key` in a fixed window and says whether it is within `limit`.
  // Atomic, so concurrent requests can't slip past. Hits over the limit still count.
  static async hit(key: string, limit: number, windowSeconds: number, now: Date, tx: Db = sql): Promise<boolean> {
    const [row] = await tx`
      insert into rate_limits (key, window_start, count) values (${key}, ${now}, 1)
      on conflict (key) do update set
        window_start = case when rate_limits.window_start <= ${now}::timestamptz - ${windowSeconds} * interval '1 second'
                            then ${now}::timestamptz else rate_limits.window_start end,
        count = case when rate_limits.window_start <= ${now}::timestamptz - ${windowSeconds} * interval '1 second'
                     then 1 else rate_limits.count + 1 end
      returning count`
    return row.count <= limit
  }
}

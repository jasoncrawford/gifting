import { app } from '../server/app.js'

// @vercel/node calls an export with .fetch as a web handler. A bare function would be called as
// listener(req, res) instead, and a Response it returned would never be written.
export default app

// Root entry point detected by Vercel's zero-configuration Express support.
// Vercel builds the whole Express app into a single Function and routes every
// request to it; static files under public/ are served from the CDN.
import app from './server/index.js'

export default app

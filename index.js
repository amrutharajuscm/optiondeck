// Root entry point detected by Vercel's zero-configuration Express support.
// Vercel builds the whole Express app into a single Function and routes every
// request to it; static files under public/ are served from the CDN.
//
// The detector requires this entry file to import `express` itself (the app is
// assembled in ./server/index.js), so import it here as well.
import express from 'express'
import app from './server/index.js'

void express

export default app

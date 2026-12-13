import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUser, verifyUser, getUserById, countUsers, setUsername } from './db.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const SECRET_FILE = path.join(ROOT, 'data', 'session-secret.key')

export const SESSION_TTL_HOURS = Math.max(1, Number(process.env.SESSION_TTL_HOURS || 24 * 7))
export const SESSION_COOKIE = 'od_session'

const MIN_PASSWORD_LENGTH = 8
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/

function normalizeUsername(username) {
  const clean = String(username || '').trim().toLowerCase()
  if (!clean) return null
  if (!USERNAME_RE.test(clean)) {
    throw new Error('User ID must be 3–32 characters: letters, numbers, dot, underscore or hyphen')
  }
  return clean
}

function loadSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET
  }
  if (process.env.VERCEL) {
    // Serverless filesystem is ephemeral/read-only. Without a fixed secret every
    // cold start invalidates sessions. A random per-instance secret keeps the app
    // functional but sessions will not survive restarts.
    console.warn('[auth] SESSION_SECRET is not set. Using an ephemeral secret — set SESSION_SECRET in Vercel env for stable sessions.')
    return crypto.randomBytes(32).toString('hex')
  }
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true })
  if (!fs.existsSync(SECRET_FILE)) {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
  }
  return fs.readFileSync(SECRET_FILE, 'utf8').trim()
}

const SECRET = loadSecret()

export async function hasUsers() {
  return (await countUsers()) > 0
}

export async function createUserAuth(email, password, username) {
  const clean = normalizeEmail(email)
  if (!EMAIL_RE.test(clean)) throw new Error('Enter a valid email address')
  if (String(password || '').length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  }
  return createUser(clean, password, normalizeUsername(username))
}

export async function verifyUserAuth(identifier, password) {
  const clean = String(identifier || '').trim().toLowerCase()
  if (!clean) return null
  return verifyUser(clean, password)
}

export async function setUsernameAuth(email, username) {
  const clean = normalizeEmail(email)
  if (!clean) throw new Error('Not signed in')
  return setUsername(clean, normalizeUsername(username))
}

export async function getUser(id) {
  return getUserById(id)
}

const normalizeEmail = email => String(email || '').trim().toLowerCase()

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('hex')
  return `v1.${body}.${sig}`
}

export function createSession(email) {
  const now = Math.floor(Date.now() / 1000)
  return sign({ email: normalizeEmail(email), iat: now, exp: now + SESSION_TTL_HOURS * 3600 })
}

export function verifySession(token) {
  const parts = String(token || '').split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const [_, body, sig] = parts
  const expected = crypto.createHmac('sha256', SECRET).update(body).digest('hex')
  const a = Buffer.from(sig)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (!payload?.email || typeof payload.exp !== 'number') return null
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null
    return { email: payload.email }
  } catch {
    return null
  }
}

export function sessionFromRequest(req) {
  const header = String(req.headers.cookie || '')
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    const name = part.slice(0, idx).trim()
    if (name === SESSION_COOKIE) return verifySession(decodeURIComponent(part.slice(idx + 1).trim()))
  }
  return null
}

export function setSessionCookie(res, token) {
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production'
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_HOURS * 3600}${secure ? '; Secure' : ''}`)
}

export function clearSessionCookie(res) {
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production'
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`)
}

const MAX_FAILURES = 8
const LOCK_MS = 10 * 60 * 1000
const failures = new Map()

function clientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown'
}

export function loginAllowed(req) {
  const entry = failures.get(clientIp(req))
  if (!entry) return { ok: true }
  if (entry.lockedUntil && Date.now() < entry.lockedUntil) {
    return { ok: false, retryAfterSec: Math.ceil((entry.lockedUntil - Date.now()) / 1000) }
  }
  return { ok: true }
}

export function recordLoginFailure(req) {
  const ip = clientIp(req)
  const entry = failures.get(ip) || { count: 0, lockedUntil: 0 }
  entry.count += 1
  if (entry.count >= MAX_FAILURES) {
    entry.lockedUntil = Date.now() + LOCK_MS
    entry.count = 0
  }
  failures.set(ip, entry)
}

export function recordLoginSuccess(req) {
  failures.delete(clientIp(req))
}

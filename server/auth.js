import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')

const USERS_FILE = process.env.DHAN_USERS_FILE || path.join(ROOT, 'users.json')
const SECRET_FILE = path.join(ROOT, 'data', 'session-secret.key')
export const SESSION_TTL_HOURS = Math.max(1, Number(process.env.SESSION_TTL_HOURS || 24 * 7))
export const SESSION_COOKIE = 'od_session'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const MIN_PASSWORD_LENGTH = 8

// ---------------------------------------------------------------------------
// Session secret (HMAC key). env override, else generated once and persisted
// in data/ (gitignored) so sessions survive server restarts.
// ---------------------------------------------------------------------------
function loadSecret() {
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16) {
    return process.env.SESSION_SECRET
  }
  fs.mkdirSync(path.dirname(SECRET_FILE), { recursive: true })
  if (!fs.existsSync(SECRET_FILE)) {
    fs.writeFileSync(SECRET_FILE, crypto.randomBytes(32).toString('hex'), { mode: 0o600 })
  }
  return fs.readFileSync(SECRET_FILE, 'utf8').trim()
}

const SECRET = loadSecret()

// ---------------------------------------------------------------------------
// Users: users.json (gitignored). Passwords stored as scrypt hash + salt.
// ---------------------------------------------------------------------------
function loadUsers() {
  try {
    const raw = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'))
    return Array.isArray(raw) ? raw : []
  } catch {
    return []
  }
}

function saveUsers(users) {
  const dir = path.dirname(USERS_FILE)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = `${USERS_FILE}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(users, null, 2))
  fs.renameSync(tmp, USERS_FILE)
}

const normalizeEmail = email => String(email || '').trim().toLowerCase()

function hashPassword(password, salt, email) {
  return crypto.scryptSync(String(password), `${salt}:${email}`, 64).toString('hex')
}

export function hasUsers() {
  return loadUsers().length > 0
}

export function createUser(email, password) {
  const clean = normalizeEmail(email)
  if (!EMAIL_RE.test(clean)) throw new Error('Enter a valid email address')
  if (String(password || '').length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`)
  }
  const users = loadUsers()
  if (users.length > 0) throw new Error('A login already exists — sign in instead')
  if (users.some(user => user.email === clean)) throw new Error('That email is already registered')

  const salt = crypto.randomBytes(16).toString('hex')
  const user = {
    email: clean,
    salt,
    hash: hashPassword(password, salt, clean),
    createdAt: new Date().toISOString(),
  }
  users.push(user)
  saveUsers(users)
  return { email: clean }
}

export function verifyUser(email, password) {
  const clean = normalizeEmail(email)
  const user = loadUsers().find(entry => entry.email === clean)
  if (!user || typeof user.hash !== 'string' || typeof user.salt !== 'string') return null
  const candidate = Buffer.from(hashPassword(password, user.salt, clean), 'hex')
  const stored = Buffer.from(user.hash, 'hex')
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return null
  return { email: user.email }
}

// ---------------------------------------------------------------------------
// Signed session token: v1.<base64url payload>.<hmac hex>
// ---------------------------------------------------------------------------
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
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_HOURS * 3600}`)
}

export function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
}

// ---------------------------------------------------------------------------
// Brute-force guard: lock the source IP after too many failed logins.
// ---------------------------------------------------------------------------
const MAX_FAILURES = 8
const LOCK_MS = 10 * 60 * 1000
const failures = new Map()

function clientIp(req) {
  return req.socket?.remoteAddress || 'unknown'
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

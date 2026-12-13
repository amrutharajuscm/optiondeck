// Storage layer.
//
// Two interchangeable drivers behind one async interface:
//   * Turso / libSQL  — when TURSO_DATABASE_URL is set (used on Vercel).
//     Uses the pure HTTP client (@libsql/client/web) so no native binary is
//     required in a serverless runtime.
//   * better-sqlite3  — local development, stored in ./data/users.db.
//
// All consumers (users, accounts, order batches) go through the helpers below,
// so the rest of the app never has to know which driver is active.
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TURSO_URL = String(process.env.TURSO_DATABASE_URL || '').trim()
const TURSO_TOKEN = String(process.env.TURSO_AUTH_TOKEN || '').trim()
const useTurso = Boolean(TURSO_URL)

let driverPromise = null
let initPromise = null

async function makeDriver() {
  if (!useTurso && process.env.VERCEL) {
    throw new Error('Database not configured: set TURSO_DATABASE_URL and TURSO_AUTH_TOKEN in the Vercel project environment variables.')
  }

  if (useTurso) {
    const { createClient } = await import('@libsql/client/web')
    const client = createClient({ url: TURSO_URL, authToken: TURSO_TOKEN || undefined })
    return {
      kind: 'turso',
      async all(sql, args = []) {
        return (await client.execute({ sql, args })).rows
      },
      async get(sql, args = []) {
        const result = await client.execute({ sql, args })
        return result.rows[0] || null
      },
      async run(sql, args = []) {
        const result = await client.execute({ sql, args })
        return {
          changes: Number(result.rowsAffected ?? 0),
          lastInsertRowid: result.lastInsertRowid != null ? Number(result.lastInsertRowid) : null,
        }
      },
    }
  }

  // Local development: synchronous better-sqlite3, wrapped to match the async API.
  const { default: Database } = await import('better-sqlite3')
  const dataDir = path.join(ROOT, 'data')
  fs.mkdirSync(dataDir, { recursive: true })
  const db = new Database(path.join(dataDir, 'users.db'))
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  return {
    kind: 'sqlite',
    async all(sql, args = []) {
      return db.prepare(sql).all(...args)
    },
    async get(sql, args = []) {
      return db.prepare(sql).get(...args) ?? null
    },
    async run(sql, args = []) {
      const result = db.prepare(sql).run(...args)
      return { changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) }
    },
  }
}

function driver() {
  if (!driverPromise) driverPromise = makeDriver()
  return driverPromise
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    username TEXT,
    password_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    label TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    access_token TEXT NOT NULL,
    quantity_multiplier REAL NOT NULL DEFAULT 1,
    env TEXT NOT NULL DEFAULT 'sandbox',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE TABLE IF NOT EXISTS order_batches (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_batches_created ON order_batches(created_at)`,
]

// Additive migrations for databases created before a column existed. Each one
// is best-effort: "duplicate column name" means it has already been applied.
const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN username TEXT`,
]

const POST_MIGRATIONS = [
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE) WHERE username IS NOT NULL`,
]

export function initDb() {
  if (!initPromise) {
    initPromise = (async () => {
      const d = await driver()
      for (const statement of SCHEMA) {
        await d.run(statement, [])
      }
      for (const statement of MIGRATIONS) {
        try {
          await d.run(statement, [])
        } catch (err) {
          if (!/duplicate column name/i.test(String(err?.message || ''))) throw err
        }
      }
      for (const statement of POST_MIGRATIONS) {
        await d.run(statement, [])
      }
    })()
  }
  return initPromise
}

export async function dbAll(sql, args = []) {
  await initDb()
  return (await driver()).all(sql, args)
}

export async function dbGet(sql, args = []) {
  await initDb()
  return (await driver()).get(sql, args)
}

export async function dbRun(sql, args = []) {
  await initDb()
  return (await driver()).run(sql, args)
}

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------
export async function createUser(email, password, username = null) {
  const clean = normalizeEmail(email)
  const cleanUser = normalizeUsername(username)
  const existing = await dbGet('SELECT id FROM users WHERE email = ?', [clean])
  if (existing) throw new Error('Email already registered')
  if (cleanUser) {
    const taken = await dbGet('SELECT id FROM users WHERE username = ? COLLATE NOCASE', [cleanUser])
    if (taken) throw new Error('User ID already taken')
  }

  const salt = crypto.randomBytes(16).toString('hex')
  const hash = hashPassword(password, salt, clean)

  await dbRun(
    "INSERT INTO users (email, username, password_hash, salt, created_at) VALUES (?, ?, ?, ?, datetime('now'))",
    [clean, cleanUser, hash, salt],
  )
  const row = await dbGet('SELECT id FROM users WHERE email = ?', [clean])
  return { id: row?.id ?? null, email: clean, username: cleanUser }
}

// Sign in with either the email or the chosen user ID (case-insensitive).
export async function verifyUser(identifier, password) {
  const clean = String(identifier || '').trim().toLowerCase()
  if (!clean) return null
  const user = await dbGet(
    'SELECT id, email, username, password_hash, salt FROM users WHERE email = ? OR username = ? COLLATE NOCASE',
    [clean, clean],
  )
  if (!user) return null

  const candidate = Buffer.from(hashPassword(password, user.salt, user.email), 'hex')
  const stored = Buffer.from(user.password_hash, 'hex')
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return null

  await dbRun("UPDATE users SET last_login = datetime('now') WHERE id = ?", [user.id])
  return { id: user.id, email: user.email, username: user.username || null }
}

export async function setUsername(email, username) {
  const clean = normalizeEmail(email)
  const cleanUser = String(username || '').trim().toLowerCase()
  const taken = await dbGet('SELECT id FROM users WHERE username = ? COLLATE NOCASE', [cleanUser])
  if (taken) {
    const owner = await dbGet('SELECT email FROM users WHERE id = ?', [taken.id])
    if (owner?.email !== clean) throw new Error('User ID already taken')
  }
  const result = await dbRun('UPDATE users SET username = ? WHERE email = ?', [cleanUser, clean])
  if (!result.changes) throw new Error('User not found')
  return cleanUser
}

export async function getUserById(id) {
  return dbGet('SELECT id, email, username, created_at, last_login FROM users WHERE id = ?', [id])
}

export async function getUserByEmail(email) {
  return dbGet('SELECT id, email, username, created_at, last_login FROM users WHERE email = ?', [normalizeEmail(email)])
}

export async function getAllUsers() {
  return dbAll('SELECT id, email, username, created_at, last_login FROM users ORDER BY created_at DESC')
}

export async function countUsers() {
  const row = await dbGet('SELECT COUNT(*) AS n FROM users', [])
  return Number(row?.n || 0)
}

export async function deleteUser(id) {
  const result = await dbRun('DELETE FROM users WHERE id = ?', [id])
  return result.changes > 0
}

function hashPassword(password, salt, email) {
  return crypto.scryptSync(String(password), `${salt}:${email}`, 64).toString('hex')
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase()
}

function normalizeUsername(username) {
  const clean = String(username || '').trim().toLowerCase()
  return clean || null
}

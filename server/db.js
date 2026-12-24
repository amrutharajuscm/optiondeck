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
    role TEXT NOT NULL DEFAULT 'user',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_login TEXT,
    approved_at TEXT,
    approved_by INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_users_email ON users(email)`,
  // Per-user accounts. Primary key is (user_id, label) so each user has an
  // isolated workspace and cannot see another user's Dhan tokens.
  `CREATE TABLE IF NOT EXISTS user_accounts (
    user_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    client_id TEXT NOT NULL,
    access_token TEXT NOT NULL,
    quantity_multiplier REAL NOT NULL DEFAULT 1,
    env TEXT NOT NULL DEFAULT 'sandbox',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, label)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_accounts_user ON user_accounts(user_id)`,
  // Per-user order batches.
  `CREATE TABLE IF NOT EXISTS user_order_batches (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_user_batches_user ON user_order_batches(user_id, created_at)`,
]

// Additive migrations for databases created before a column existed. Each one
// is best-effort: "duplicate column name" means it has already been applied.
const MIGRATIONS = [
  `ALTER TABLE users ADD COLUMN username TEXT`,
  `ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user'`,
  `ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'pending'`,
  `ALTER TABLE users ADD COLUMN approved_at TEXT`,
  `ALTER TABLE users ADD COLUMN approved_by INTEGER`,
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
      await runDataMigrations(d)
    })()
  }
  return initPromise
}

async function tableExists(d, name) {
  const row = await d.get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [name])
  return Boolean(row?.name)
}

async function columnExists(d, table, column) {
  // PRAGMA table_info is supported by both better-sqlite3 and libSQL.
  const rows = await d.all(`PRAGMA table_info(${table})`, [])
  return rows.some(r => String(r.name).toLowerCase() === column.toLowerCase())
}

async function runDataMigrations(d) {
  // 1) Users: ensure there is an admin and the owner is not locked out.
  //    - If no admin exists, promote the earliest user (the owner) to admin+approved.
  //    - Pre-approval-migration DBs added role/status columns with defaults
  //      ('user'/'pending') for existing rows; we detect that case by the
  //      absence of any admin and promote only the first user.
  //    - Other users remain pending unless already approved (new signups must
  //      be explicitly approved by admin).
  const users = await d.all('SELECT id, role, status FROM users ORDER BY id ASC', [])
  if (users.length > 0) {
    const hasAdmin = users.some(u => u.role === 'admin')
    const first = users[0]
    if (!hasAdmin) {
      await d.run(
        "UPDATE users SET role='admin', status='approved', approved_at=COALESCE(approved_at, datetime('now')) WHERE id=?",
        [first.id],
      )
    } else {
      await d.run("UPDATE users SET role='admin' WHERE id=? AND (role IS NULL OR role='')", [first.id])
    }
    await d.run("UPDATE users SET status='approved' WHERE status IS NULL OR status=''", [])
    // If this DB predates approval columns (everyone defaulted to pending/user,
    // no approved users at all), approve only the first/admin to avoid owner lockout.
    // Do NOT mass-approve everyone: that would defeat the new approval requirement.
  }

  // 2) Accounts: migrate legacy global `accounts` table into per-user `user_accounts`.
  if (await tableExists(d, 'accounts')) {
    const hasUserId = await columnExists(d, 'accounts', 'user_id')
    const adminId = users[0]?.id ?? null
    const legacy = await d.all('SELECT label, client_id, access_token, quantity_multiplier, env, updated_at FROM accounts', [])
    if (adminId && legacy.length > 0) {
      for (const row of legacy) {
        await d.run(
          "INSERT OR IGNORE INTO user_accounts (user_id,label,client_id,access_token,quantity_multiplier,env,updated_at) VALUES (?,?,?,?,?,?,?)",
          [adminId, row.label, row.client_id, row.access_token, row.quantity_multiplier ?? 1, row.env || 'sandbox', row.updated_at || new Date().toISOString()],
        )
      }
    }
    // Drop legacy table only after successful copy (or if it was empty).
    // Keep it around when there is no admin user yet (no users) to avoid data loss.
    if (adminId || legacy.length === 0) {
      await d.run('DROP TABLE IF EXISTS accounts', [])
    } else if (!hasUserId) {
      // No users yet but legacy rows exist: add user_id column so we can backfill later.
      try { await d.run('ALTER TABLE accounts ADD COLUMN user_id INTEGER', []) } catch {}
    }
  }

  // 3) Order batches: migrate legacy global `order_batches` into per-user table.
  if (await tableExists(d, 'order_batches')) {
    const adminId = users[0]?.id ?? null
    const legacy = await d.all('SELECT id, payload, created_at FROM order_batches ORDER BY seq ASC', [])
    if (adminId && legacy.length > 0) {
      for (const row of legacy) {
        await d.run(
          'INSERT OR IGNORE INTO user_order_batches (user_id,id,payload,created_at) VALUES (?,?,?,?)',
          [adminId, row.id, row.payload, row.created_at || new Date().toISOString()],
        )
      }
    }
    if (adminId || legacy.length === 0) {
      await d.run('DROP TABLE IF EXISTS order_batches', [])
    }
  }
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

  // First user becomes the admin and is auto-approved. Everyone else starts as
  // a pending regular user and must be approved by an admin before they can log in.
  const existingCount = await countUsers()
  const role = existingCount === 0 ? 'admin' : 'user'
  const status = existingCount === 0 ? 'approved' : 'pending'
  const approvedAt = existingCount === 0 ? new Date().toISOString() : null

  const salt = crypto.randomBytes(16).toString('hex')
  const hash = hashPassword(password, salt, clean)

  await dbRun(
    "INSERT INTO users (email, username, password_hash, salt, role, status, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'), ?)",
    [clean, cleanUser, hash, salt, role, status, approvedAt],
  )
  const row = await dbGet('SELECT id, role, status FROM users WHERE email = ?', [clean])
  return { id: row?.id ?? null, email: clean, username: cleanUser, role: row?.role || role, status: row?.status || status }
}

// Sign in with either the email or the chosen user ID (case-insensitive).
export async function verifyUser(identifier, password) {
  const clean = String(identifier || '').trim().toLowerCase()
  if (!clean) return null
  const user = await dbGet(
    'SELECT id, email, username, password_hash, salt, role, status FROM users WHERE email = ? OR username = ? COLLATE NOCASE',
    [clean, clean],
  )
  if (!user) return null

  const candidate = Buffer.from(hashPassword(password, user.salt, user.email), 'hex')
  const stored = Buffer.from(user.password_hash, 'hex')
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return null

  const status = user.status || 'approved'
  if (status === 'pending') {
    const err = new Error('Your account is pending admin approval.')
    err.code = 'PENDING_APPROVAL'
    throw err
  }
  if (status === 'rejected' || status === 'disabled') {
    const err = new Error('Your account is not approved. Contact the admin.')
    err.code = 'ACCOUNT_DISABLED'
    throw err
  }

  await dbRun("UPDATE users SET last_login = datetime('now') WHERE id = ?", [user.id])
  return { id: user.id, email: user.email, username: user.username || null, role: user.role || 'user', status }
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
  return dbGet('SELECT id, email, username, role, status, created_at, last_login, approved_at FROM users WHERE id = ?', [id])
}

export async function getUserByEmail(email) {
  return dbGet('SELECT id, email, username, role, status, created_at, last_login, approved_at FROM users WHERE email = ?', [normalizeEmail(email)])
}

export async function getAllUsers() {
  return dbAll('SELECT id, email, username, role, status, created_at, last_login, approved_at FROM users ORDER BY created_at DESC')
}

export async function listPendingUsers() {
  return dbAll("SELECT id, email, username, role, status, created_at FROM users WHERE status = 'pending' ORDER BY created_at ASC")
}

export async function countUsers() {
  const row = await dbGet('SELECT COUNT(*) AS n FROM users', [])
  return Number(row?.n || 0)
}

export async function deleteUser(id) {
  const result = await dbRun('DELETE FROM users WHERE id = ?', [id])
  return result.changes > 0
}

export async function approveUser(id, adminId) {
  const result = await dbRun(
    "UPDATE users SET status='approved', approved_at=datetime('now'), approved_by=? WHERE id=? AND status!='approved'",
    [adminId ?? null, id],
  )
  return result.changes > 0
}

export async function rejectUser(id) {
  const result = await dbRun("UPDATE users SET status='rejected' WHERE id=?", [id])
  return result.changes > 0
}

export async function setUserStatus(id, status) {
  const allowed = ['approved', 'pending', 'rejected', 'disabled']
  if (!allowed.includes(status)) throw new Error('invalid status')
  const result = await dbRun('UPDATE users SET status=? WHERE id=?', [status, id])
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

// ---------------------------------------------------------------------------
// Per-user accounts (Dhan credentials)
// ---------------------------------------------------------------------------
export async function listUserAccounts(userId) {
  return dbAll(
    'SELECT label, client_id, access_token, quantity_multiplier, env, updated_at FROM user_accounts WHERE user_id=? ORDER BY label',
    [userId],
  )
}

export async function getUserAccount(userId, label) {
  return dbGet(
    'SELECT label, client_id, access_token, quantity_multiplier, env, updated_at FROM user_accounts WHERE user_id=? AND label=?',
    [userId, label],
  )
}

export async function upsertUserAccount(userId, account) {
  await dbRun(
    `INSERT INTO user_accounts (user_id,label,client_id,access_token,quantity_multiplier,env,updated_at)
     VALUES (?,?,?,?,?,?,datetime('now'))
     ON CONFLICT(user_id,label) DO UPDATE SET
       client_id=excluded.client_id,
       access_token=excluded.access_token,
       quantity_multiplier=excluded.quantity_multiplier,
       env=excluded.env,
       updated_at=datetime('now')`,
    [userId, account.label, account.clientId, account.accessToken, account.quantityMultiplier ?? 1, account.env || 'sandbox'],
  )
}

export async function deleteUserAccount(userId, label) {
  const result = await dbRun('DELETE FROM user_accounts WHERE user_id=? AND label=?', [userId, label])
  return result.changes > 0
}

// ---------------------------------------------------------------------------
// Per-user order batches
// ---------------------------------------------------------------------------
export async function insertUserBatch(userId, batch) {
  await dbRun(
    'INSERT INTO user_order_batches (user_id, id, payload, created_at) VALUES (?, ?, ?, ?)',
    [userId, batch.id, JSON.stringify(batch), batch.createdAt || new Date().toISOString()],
  )
  await dbRun(
    `DELETE FROM user_order_batches WHERE user_id=? AND seq NOT IN (
       SELECT seq FROM user_order_batches WHERE user_id=? ORDER BY seq DESC LIMIT 200
     )`,
    [userId, userId],
  )
}

export async function updateUserBatch(userId, batch) {
  const result = await dbRun(
    'UPDATE user_order_batches SET payload=? WHERE user_id=? AND id=?',
    [JSON.stringify(batch), userId, batch.id],
  )
  return result.changes > 0
}

export async function listUserBatches(userId, limit = 20) {
  const n = Math.max(1, Math.min(Number(limit) || 20, 200))
  const rows = await dbAll(
    'SELECT payload FROM user_order_batches WHERE user_id=? ORDER BY seq DESC LIMIT ?',
    [userId, n],
  )
  return rows.map(r => { try { return JSON.parse(r.payload) } catch { return null } }).filter(Boolean)
}

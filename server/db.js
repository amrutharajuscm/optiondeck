import Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')
const DB_DIR = path.join(ROOT, 'data')
const DB_PATH = path.join(DB_DIR, 'users.db')

fs.mkdirSync(DB_DIR, { recursive: true })

const db = new Database(DB_PATH)

db.pragma('journal_mode = WAL')
db.pragma('foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_login TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
`)

export function createUser(email, password) {
  const stmt = db.prepare('SELECT id FROM users WHERE email = ?')
  const existing = stmt.get(email.toLowerCase())
  if (existing) throw new Error('Email already registered')

  const salt = crypto.randomBytes(16).toString('hex')
  const hash = hashPassword(password, salt, email.toLowerCase())

  const insert = db.prepare('INSERT INTO users (email, password_hash, salt, created_at) VALUES (?, ?, ?, datetime(\'now\'))')
  const result = insert.run(email.toLowerCase(), hash, salt)
  return { id: result.lastInsertRowid, email: email.toLowerCase() }
}

export function verifyUser(email, password) {
  const stmt = db.prepare('SELECT id, email, password_hash, salt FROM users WHERE email = ?')
  const user = stmt.get(email.toLowerCase())
  if (!user) return null

  const candidate = Buffer.from(hashPassword(password, user.salt, user.email), 'hex')
  const stored = Buffer.from(user.password_hash, 'hex')
  if (candidate.length !== stored.length || !crypto.timingSafeEqual(candidate, stored)) return null

  db.prepare('UPDATE users SET last_login = datetime(\'now\') WHERE id = ?').run(user.id)
  return { id: user.id, email: user.email }
}

export function getUserById(id) {
  const stmt = db.prepare('SELECT id, email, created_at, last_login FROM users WHERE id = ?')
  return stmt.get(id) || null
}

export function getAllUsers() {
  const stmt = db.prepare('SELECT id, email, created_at, last_login FROM users ORDER BY created_at DESC')
  return stmt.all()
}

export function deleteUser(id) {
  const stmt = db.prepare('DELETE FROM users WHERE id = ?')
  return stmt.run(id).changes > 0
}

function hashPassword(password, salt, email) {
  return crypto.scryptSync(String(password), `${salt}:${email}`, 64).toString('hex')
}

import crypto from 'node:crypto'
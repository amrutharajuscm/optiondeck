import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbAll, dbGet, dbRun } from './db.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const MAX_BATCHES = 200

let migrationPromise = null

// One-time import of the legacy data/orders.json file into the database.
async function ensureMigrated() {
  if (!migrationPromise) {
    migrationPromise = (async () => {
      const count = await dbGet('SELECT COUNT(*) AS n FROM order_batches', [])
      if (Number(count?.n || 0) > 0) return
      const file = path.join(ROOT, 'data', 'orders.json')
      let legacy = null
      try {
        legacy = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {
        return
      }
      if (!Array.isArray(legacy) || legacy.length === 0) return
      // Insert oldest first so the sequence order matches chronology.
      for (const batch of [...legacy].reverse()) {
        if (!batch?.id) continue
        await dbRun(
          'INSERT OR IGNORE INTO order_batches (id, payload, created_at) VALUES (?, ?, ?)',
          [batch.id, JSON.stringify(batch), batch.createdAt || new Date().toISOString()],
        )
      }
    })()
  }
  return migrationPromise
}

export async function appendBatch(batch) {
  await ensureMigrated()
  await dbRun(
    'INSERT INTO order_batches (id, payload, created_at) VALUES (?, ?, ?)',
    [batch.id, JSON.stringify(batch), batch.createdAt || new Date().toISOString()],
  )
  // Keep the table bounded.
  await dbRun(
    `DELETE FROM order_batches WHERE seq NOT IN (
       SELECT seq FROM order_batches ORDER BY seq DESC LIMIT ${MAX_BATCHES}
     )`,
    [],
  )
}

export async function listBatches(limit = 20) {
  await ensureMigrated()
  const n = Math.max(1, Math.min(Number(limit) || 20, MAX_BATCHES))
  const rows = await dbAll(
    `SELECT payload FROM order_batches ORDER BY seq DESC LIMIT ${n}`,
    [],
  )
  return rows
    .map(row => {
      try {
        return JSON.parse(row.payload)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

export async function findBatch(id) {
  await ensureMigrated()
  const row = await dbGet('SELECT payload FROM order_batches WHERE id = ?', [id])
  if (!row) return null
  try {
    return JSON.parse(row.payload)
  } catch {
    return null
  }
}

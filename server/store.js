import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data')
const LOG_FILE = path.join(DATA_DIR, 'orders.json')
const MAX_BATCHES = 200

let writeChain = Promise.resolve()

async function readAll() {
  try {
    const parsed = JSON.parse(await fs.readFile(LOG_FILE, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function appendBatch(batch) {
  writeChain = writeChain.then(async () => {
    await fs.mkdir(DATA_DIR, { recursive: true })
    const all = await readAll()
    all.unshift(batch)
    await fs.writeFile(LOG_FILE, JSON.stringify(all.slice(0, MAX_BATCHES), null, 2))
  })
  return writeChain
}

export async function listBatches(limit = 20) {
  const all = await readAll()
  return all.slice(0, Math.max(1, Math.min(limit, MAX_BATCHES)))
}

export async function findBatch(id) {
  const all = await readAll()
  return all.find(batch => batch.id === id) || null
}

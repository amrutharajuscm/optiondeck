import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dbAll, dbRun } from './db.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function accountsFilePath() {
  return process.env.DHAN_ACCOUNTS_FILE
    ? path.resolve(process.cwd(), process.env.DHAN_ACCOUNTS_FILE)
    : path.join(ROOT, 'accounts.json')
}

function normalize(list) {
  if (!Array.isArray(list)) throw new Error('accounts must be an array')
  const seen = new Set()
  return list.map((raw, index) => {
    const label = String(raw?.label || `account-${index + 1}`).trim()
    const clientId = String(raw?.clientId || '').trim()
    const accessToken = String(raw?.accessToken || '').trim()
    if (!label) throw new Error(`account #${index + 1} needs a label`)
    if (!/^\d+$/.test(clientId)) throw new Error(`account "${label}" needs a numeric clientId`)
    if (accessToken.length < 20) throw new Error(`account "${label}" needs an accessToken`)
    if (seen.has(label)) throw new Error(`duplicate account label: ${label}`)
    seen.add(label)
    const multiplier = Number(raw?.quantityMultiplier ?? 1)
    const env = String(raw?.env || process.env.DHAN_ENV || 'sandbox').toLowerCase()
    return {
      label,
      clientId,
      accessToken,
      quantityMultiplier: Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1,
      env: env === 'live' ? 'live' : 'sandbox',
    }
  })
}

export async function loadAccounts() {
  const inline = process.env.DHAN_ACCOUNTS
  if (inline) {
    let parsed
    try {
      parsed = JSON.parse(inline)
    } catch {
      throw new Error('DHAN_ACCOUNTS is not valid JSON')
    }
    return normalize(parsed)
  }

  const rows = await dbAll(
    'SELECT label, client_id, access_token, quantity_multiplier, env FROM accounts ORDER BY label',
  )
  if (rows.length) {
    return normalize(rows.map(row => ({
      label: row.label,
      clientId: row.client_id,
      accessToken: row.access_token,
      quantityMultiplier: row.quantity_multiplier,
      env: row.env,
    })))
  }

  // One-time migration: import a legacy accounts.json into the database.
  const file = accountsFilePath()
  if (fs.existsSync(file)) {
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      throw new Error(`${file} is not valid JSON`)
    }
    const migrated = normalize(parsed)
    await saveAccounts(migrated)
    return migrated
  }

  throw new Error('No accounts configured. Add an account in the web UI.')
}

export async function saveAccounts(list) {
  if (process.env.DHAN_ACCOUNTS) {
    throw new Error('Accounts are managed by the DHAN_ACCOUNTS env var. Remove it to manage accounts from the UI.')
  }
  const normalized = normalize(list)
  await dbRun('DELETE FROM accounts', [])
  for (const account of normalized) {
    await dbRun(
      "INSERT INTO accounts (label, client_id, access_token, quantity_multiplier, env, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'))",
      [account.label, account.clientId, account.accessToken, account.quantityMultiplier, account.env],
    )
  }
  return normalized
}

export function publicAccounts(accounts) {
  return accounts.map(account => ({
    label: account.label,
    clientIdMasked: `••••${account.clientId.slice(-4)}`,
    quantityMultiplier: account.quantityMultiplier,
    env: account.env,
  }))
}

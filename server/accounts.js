import { listUserAccounts, upsertUserAccount, deleteUserAccount, getUserAccount } from './db.js'

export function normalizeAccounts(list) {
  if (!Array.isArray(list)) throw new Error('accounts must be an array')
  const seen = new Set()
  return list.map((raw, index) => {
    const label = String(raw?.label || `account-${index + 1}`).trim()
    const clientId = String(raw?.clientId || '').trim()
    const accessToken = String(raw?.accessToken || '').trim()
    if (!label) throw new Error(`account #${index + 1} needs a label`)
    if (!/^\d+$/.test(clientId)) throw new Error(`account "${label}" needs a numeric clientId`)
    if (accessToken.length < 8) throw new Error(`account "${label}" needs an accessToken or API key`)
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

export async function loadAccounts(userId) {
  const rows = await listUserAccounts(userId)
  return normalizeAccounts(rows.map(row => ({
    label: row.label,
    clientId: row.client_id,
    accessToken: row.access_token,
    quantityMultiplier: row.quantity_multiplier,
    env: row.env,
  })))
}

export async function saveAccount(userId, account) {
  const [normalized] = normalizeAccounts([account])
  await upsertUserAccount(userId, normalized)
  return normalized
}

export async function removeAccount(userId, label) {
  return deleteUserAccount(userId, label)
}

export async function getAccount(userId, label) {
  const row = await getUserAccount(userId, label)
  if (!row) return null
  const [normalized] = normalizeAccounts([{
    label: row.label,
    clientId: row.client_id,
    accessToken: row.access_token,
    quantityMultiplier: row.quantity_multiplier,
    env: row.env,
  }])
  return normalized
}

export function publicAccounts(accounts) {
  return accounts.map(account => ({
    label: account.label,
    clientIdMasked: `••••${String(account.clientId).slice(-4)}`,
    quantityMultiplier: account.quantityMultiplier,
    env: account.env,
  }))
}

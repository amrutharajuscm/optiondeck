import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../data')
// On serverless the bundle filesystem is read-only; /tmp is the only writable
// location (per-instance, not shared). Local dev keeps it under ./data.
const CACHE_DIR = process.env.VERCEL ? os.tmpdir() : DATA_DIR
const CSV_FILE = path.join(CACHE_DIR, 'scrip-master.csv')
const CSV_URL = 'https://images.dhan.co/api-data/api-scrip-master.csv'
const TTL_MS = 24 * 60 * 60 * 1000
const MAX_RESULTS = 20

let cache = null
let cacheAt = 0

const SEGMENT_SUFFIX = {
  E: 'EQ',
  D: 'FNO',
  C: 'CURRENCY',
  M: 'COMM',
}

const INDEX_DEFS = {
  NIFTY: { exchange: 'NSE', exchangeSegment: 'NSE_FNO', prefix: 'NIFTY-' },
  SENSEX: { exchange: 'BSE', exchangeSegment: 'BSE_FNO', prefix: 'SENSEX-' },
  CRUDE: { exchange: 'MCX', exchangeSegment: 'MCX_COMM', prefix: 'CRUDEOIL' },
}

function parseCsv(content) {
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (ch !== '\r') {
      field += ch
    }
  }
  if (field || row.length) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

async function readCsv() {
  const now = Date.now()
  if (cache && now - cacheAt < TTL_MS) return cache

  let content = null
  const stat = await fs.stat(CSV_FILE).catch(() => null)
  if (stat && now - stat.mtimeMs < TTL_MS) {
    content = await fs.readFile(CSV_FILE, 'utf8').catch(() => null)
  }

  if (!content) {
    try {
      const res = await fetch(CSV_URL, { signal: AbortSignal.timeout(90000) })
      if (!res.ok) throw new Error(`scrip master download failed (${res.status})`)
      content = await res.text()
      // Best-effort disk cache. Failure (e.g. read-only FS) is not fatal.
      try {
        await fs.mkdir(CACHE_DIR, { recursive: true })
        await fs.writeFile(CSV_FILE, content)
      } catch {
        // ignore — keep the in-memory copy only
      }
    } catch (err) {
      const fallback = await fs.readFile(CSV_FILE, 'utf8').catch(() => null)
      if (fallback) content = fallback
      else throw new Error(`scrip master unavailable: ${err.message}`)
    }
  }

  const parsed = parseCsv(content)
  const headers = (parsed.shift() || []).map(h => h.trim())
  const idx = Object.fromEntries(headers.map((h, i) => [h, i]))
  cache = { idx, rows: parsed.filter(r => r.length > 3) }
  cacheAt = now
  return cache
}

function toExchangeSegment(exchange, segment) {
  const suffix = SEGMENT_SUFFIX[segment]
  if (!suffix) return null
  return `${exchange}_${suffix}`
}

export async function searchInstruments(query, { exchange, limit = MAX_RESULTS } = {}) {
  const q = String(query || '').trim().toUpperCase()
  if (q.length < 1) return []

  const { idx, rows } = await readCsv()
  const equity = []
  const derivatives = []
  const wantedExchange = exchange ? String(exchange).toUpperCase() : null

  for (const row of rows) {
    const symbol = (row[idx.SEM_TRADING_SYMBOL] || '').toUpperCase()
    const name = (row[idx.SM_SYMBOL_NAME] || '').toUpperCase()
    if (!symbol && !name) continue
    if (!symbol.includes(q) && !name.includes(q)) continue

    const ex = (row[idx.SEM_EXM_EXCH_ID] || '').toUpperCase()
    if (wantedExchange && ex !== wantedExchange) continue

    const segment = (row[idx.SEM_SEGMENT] || '').toUpperCase()
    const exchangeSegment = toExchangeSegment(ex, segment)
    if (!exchangeSegment) continue

    const item = {
      securityId: row[idx.SEM_SMST_SECURITY_ID],
      symbol,
      name: row[idx.SM_SYMBOL_NAME] || '',
      exchange: ex,
      segment,
      instrument: row[idx.SEM_INSTRUMENT_NAME] || '',
      exchangeSegment,
      expiry: row[idx.SEM_EXPIRY_DATE] || '',
      strike: row[idx.SEM_STRIKE_PRICE] || '',
      optionType: row[idx.SEM_OPTION_TYPE] || '',
    }

    if (segment === 'E') equity.push(item)
    else if (derivatives.length < 2000) derivatives.push(item)
  }

  const matches = [...equity, ...derivatives]

  const score = item => {
    let s = 0
    if (item.symbol === q) s += 100
    else if (item.symbol.startsWith(q)) s += 50
    else if (item.symbol.includes(q)) s += 20
    if (item.segment === 'E') s += 30
    if (item.exchange === 'NSE') s += 5
    s -= item.symbol.length / 100
    return s
  }

  return matches.sort((a, b) => score(b) - score(a)).slice(0, limit)
}

function expiryLabel(value) {
  const date = new Date(String(value).replace(' ', 'T'))
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}

function isExpired(expiryStr) {
  if (!expiryStr) return true
  const expiryDate = new Date(String(expiryStr).replace(' ', 'T'))
  return expiryDate < new Date()
}

export async function getIndexMeta() {
  const { idx, rows } = await readCsv()
  const underlyings = []

  for (const [name, def] of Object.entries(INDEX_DEFS)) {
    const expiries = new Map()
    const futures = []

    // MCX uses OPTFUT/FUTCOM, NSE/BSE use OPTIDX/FUTIDX
    const optInstrument = name === 'CRUDE' ? 'OPTFUT' : 'OPTIDX'
    const futInstrument = name === 'CRUDE' ? 'FUTCOM' : 'FUTIDX'

    for (const row of rows) {
      if ((row[idx.SEM_EXM_EXCH_ID] || '').toUpperCase() !== def.exchange) continue
      const symbol = (row[idx.SEM_TRADING_SYMBOL] || '').toUpperCase()
      if (!symbol.startsWith(def.prefix)) continue

      const instrument = row[idx.SEM_INSTRUMENT_NAME] || ''
      const expiry = row[idx.SEM_EXPIRY_DATE] || ''

      // Skip expired expiries
      if (isExpired(expiry)) continue

      if (instrument === optInstrument) {
        const entry = expiries.get(expiry) || { value: expiry, label: expiryLabel(expiry), options: 0 }
        entry.options += 1
        expiries.set(expiry, entry)
      } else if (instrument === futInstrument) {
        futures.push({
          securityId: row[idx.SEM_SMST_SECURITY_ID],
          symbol,
          expiry,
          label: expiryLabel(expiry),
          lotSize: Number(row[idx.SEM_LOT_UNITS]) || null,
        })
      }
    }

    underlyings.push({
      name,
      exchange: def.exchange,
      exchangeSegment: def.exchangeSegment,
      expiries: [...expiries.values()].sort((a, b) => a.value.localeCompare(b.value)),
      futures: futures.sort((a, b) => a.expiry.localeCompare(b.expiry)).slice(0, 12),
    })
  }

  return underlyings
}

export async function getIndexChain(underlying, expiry) {
  const name = String(underlying || '').toUpperCase()
  const def = INDEX_DEFS[name]
  if (!def) throw new Error('underlying must be NIFTY, SENSEX or CRUDE')
  if (!expiry) throw new Error('expiry is required')

  const { idx, rows } = await readCsv()
  const strikes = new Map()

  // MCX uses OPTFUT for commodity options, NSE/BSE use OPTIDX
  const optionInstrument = name === 'CRUDE' ? 'OPTFUT' : 'OPTIDX'

  for (const row of rows) {
    if ((row[idx.SEM_EXM_EXCH_ID] || '').toUpperCase() !== def.exchange) continue
    if ((row[idx.SEM_INSTRUMENT_NAME] || '') !== optionInstrument) continue
    if ((row[idx.SEM_EXPIRY_DATE] || '') !== expiry) continue

    const symbol = (row[idx.SEM_TRADING_SYMBOL] || '').toUpperCase()
    if (!symbol.startsWith(def.prefix)) continue

    const strike = Number(row[idx.SEM_STRIKE_PRICE])
    if (!(strike > 0)) continue

    const optionType = (row[idx.SEM_OPTION_TYPE] || '').toUpperCase()
    if (optionType !== 'CE' && optionType !== 'PE') continue

    const entry = strikes.get(strike) || { strike, ce: null, pe: null }
    entry[optionType === 'CE' ? 'ce' : 'pe'] = {
      securityId: row[idx.SEM_SMST_SECURITY_ID],
      symbol,
      lotSize: Number(row[idx.SEM_LOT_UNITS]) || null,
      tickSize: Number(row[idx.SEM_TICK_SIZE]) || null,
    }
    strikes.set(strike, entry)
  }

  return {
    underlying: name,
    exchangeSegment: def.exchangeSegment,
    expiry,
    expiryLabel: expiryLabel(expiry),
    strikes: [...strikes.values()].sort((a, b) => a.strike - b.strike),
  }
}

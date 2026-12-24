import express from 'express'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAccounts, saveAccount, removeAccount, publicAccounts } from './accounts.js'
import * as dhan from './dhan.js'
import { appendBatch, listBatches, saveBatch } from './store.js'
import { searchInstruments, getIndexMeta, getIndexChain } from './instruments.js'
import { initDb, getUserByEmail, listPendingUsers, getAllUsers, approveUser, rejectUser, setUserStatus } from './db.js'
import {
  hasUsers, createUserAuth, verifyUserAuth, setUsernameAuth, createSession, sessionFromRequest,
  setSessionCookie, clearSessionCookie,
  loginAllowed, recordLoginFailure, recordLoginSuccess, SESSION_TTL_HOURS,
} from './auth.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
const PORT = Number(process.env.PORT || 8790)
const HOST = process.env.HOST || '127.0.0.1'
const MAX_QUANTITY = Number(process.env.MAX_QUANTITY || 100000)
const STAGGER_MS = Math.max(0, Number(process.env.STAGGER_MS || 0))

const TRANSACTION_TYPES = ['BUY', 'SELL']
const SEGMENTS = ['NSE_EQ', 'NSE_FNO', 'BSE_EQ', 'BSE_FNO', 'MCX_COMM']
const PRODUCTS = ['CNC', 'INTRADAY', 'MARGIN', 'MTF']
const ORDER_TYPES = ['LIMIT', 'MARKET']
const VALIDITIES = ['DAY', 'IOC']

// Dhan rejects orders when the product type doesn't match the segment with
// DH-906 "Trades are not allowed for this Product / Scrip". Derivatives only
// allow INTRADAY or MARGIN; CNC and MTF are equity-only.
const EQUITY_PRODUCTS = ['CNC', 'INTRADAY', 'MARGIN', 'MTF']
const DERIVATIVE_PRODUCTS = ['INTRADAY', 'MARGIN']
const PRODUCTS_BY_SEGMENT = {
  NSE_EQ: EQUITY_PRODUCTS,
  BSE_EQ: EQUITY_PRODUCTS,
  NSE_FNO: DERIVATIVE_PRODUCTS,
  BSE_FNO: DERIVATIVE_PRODUCTS,
  MCX_COMM: DERIVATIVE_PRODUCTS,
}

function allowedProductsFor(segment) {
  return PRODUCTS_BY_SEGMENT[segment] || PRODUCTS
}

// Access tokens must be pure ASCII — HTTP headers reject non-latin-1 bytes
// (e.g. ₹ = 8377) with a cryptic "ByteString" error. Catch it early.
function validateAccessToken(token) {
  for (let i = 0; i < token.length; i++) {
    if (token.charCodeAt(i) > 127) {
      return false
    }
  }
  return true
}

async function getUserAccounts(req) {
  const list = await loadAccounts(req.user.id)
  return list
}
function accountMap(accounts) {
  return new Map(accounts.map(account => [account.label, account]))
}

function sanitizeCorrelation(value) {
  return String(value).replace(/[^a-zA-Z0-9 _-]/g, '').slice(0, 30) || `mr-${Date.now()}`
}

function validate(body, accountsList = []) {
  const errors = []

  const transactionType = String(body.transactionType || '').toUpperCase()
  if (!TRANSACTION_TYPES.includes(transactionType)) errors.push('transactionType must be BUY or SELL')

  const exchangeSegment = String(body.exchangeSegment || 'NSE_EQ').toUpperCase()
  if (!SEGMENTS.includes(exchangeSegment)) errors.push('unsupported exchangeSegment')

  const productType = String(body.productType || 'CNC').toUpperCase()
  if (!PRODUCTS.includes(productType)) errors.push('unsupported productType')
  else if (!allowedProductsFor(exchangeSegment).includes(productType)) {
    errors.push(`productType ${productType} is not allowed for ${exchangeSegment}; use ${allowedProductsFor(exchangeSegment).join(' or ')}`)
  }

  const orderType = String(body.orderType || 'MARKET').toUpperCase()
  if (!ORDER_TYPES.includes(orderType)) errors.push('orderType must be LIMIT or MARKET')

  const validity = String(body.validity || 'DAY').toUpperCase()
  if (!VALIDITIES.includes(validity)) errors.push('validity must be DAY or IOC')

  const securityId = String(body.securityId || '').trim()
  if (!/^\d+$/.test(securityId)) errors.push('securityId must be numeric')

  const quantity = Number(body.quantity)
  if (!Number.isInteger(quantity) || quantity < 1) errors.push('quantity must be a positive integer')
  else if (quantity > MAX_QUANTITY) errors.push(`quantity exceeds MAX_QUANTITY (${MAX_QUANTITY})`)

  let price = 0
  if (orderType === 'LIMIT') {
    price = Number(body.price)
    if (!(price > 0)) errors.push('price must be > 0 for LIMIT orders')
  }

  let triggerPrice
  if (body.triggerPrice !== undefined && body.triggerPrice !== null && body.triggerPrice !== '') {
    triggerPrice = Number(body.triggerPrice)
    if (!(triggerPrice > 0)) errors.push('triggerPrice must be > 0 when provided')
  }

  const accounts = Array.isArray(body.accounts)
    ? [...new Set(body.accounts.map(String).map(v => v.trim()).filter(Boolean))]
    : []
  if (accounts.length === 0) errors.push('select at least one account')
  const known = accountMap(accountsList)
  const unknown = accounts.filter(label => !known.has(label))
  if (unknown.length) errors.push(`unknown account(s): ${unknown.join(', ')}`)

  return {
    errors,
    order: {
      transactionType,
      exchangeSegment,
      productType,
      orderType,
      validity,
      securityId,
      quantity,
      price,
      triggerPrice,
      accounts,
    },
  }
}

function validateSuperOrder(body, accountsList = []) {
  const errors = []

  const transactionType = String(body.transactionType || '').toUpperCase()
  if (!TRANSACTION_TYPES.includes(transactionType)) errors.push('transactionType must be BUY or SELL')

  const exchangeSegment = String(body.exchangeSegment || 'NSE_EQ').toUpperCase()
  if (!SEGMENTS.includes(exchangeSegment)) errors.push('unsupported exchangeSegment')

  const productType = String(body.productType || 'INTRADAY').toUpperCase()
  if (!PRODUCTS.includes(productType)) errors.push('unsupported productType')
  else if (!allowedProductsFor(exchangeSegment).includes(productType)) {
    errors.push(`productType ${productType} is not allowed for ${exchangeSegment}; use ${allowedProductsFor(exchangeSegment).join(' or ')}`)
  }

  const orderType = String(body.orderType || 'LIMIT').toUpperCase()
  if (!ORDER_TYPES.includes(orderType)) errors.push('orderType must be LIMIT or MARKET')

  const validity = String(body.validity || 'DAY').toUpperCase()
  if (!VALIDITIES.includes(validity)) errors.push('validity must be DAY or IOC')

  const securityId = String(body.securityId || '').trim()
  if (!/^\d+$/.test(securityId)) errors.push('securityId must be numeric')

  const quantity = Number(body.quantity)
  if (!Number.isInteger(quantity) || quantity < 1) errors.push('quantity must be a positive integer')
  else if (quantity > MAX_QUANTITY) errors.push(`quantity exceeds MAX_QUANTITY (${MAX_QUANTITY})`)

  let price = 0
  if (orderType === 'LIMIT') {
    price = Number(body.price)
    if (!(price > 0)) errors.push('price must be > 0 for LIMIT orders')
  }

  const targetPrice = Number(body.targetPrice)
  if (!(targetPrice > 0)) errors.push('targetPrice must be > 0')

  const stopLossPrice = Number(body.stopLossPrice)
  if (!(stopLossPrice > 0)) errors.push('stopLossPrice must be > 0')

  const trailingJump = Number(body.trailingJump || 0)
  if (trailingJump < 0) errors.push('trailingJump must be >= 0')

  const accounts = Array.isArray(body.accounts)
    ? [...new Set(body.accounts.map(String).map(v => v.trim()).filter(Boolean))]
    : []
  if (accounts.length === 0) errors.push('select at least one account')
  const known = accountMap(accountsList)
  const unknown = accounts.filter(label => !known.has(label))
  if (unknown.length) errors.push(`unknown account(s): ${unknown.join(', ')}`)

  return {
    errors,
    order: {
      transactionType,
      exchangeSegment,
      productType,
      orderType,
      validity,
      securityId,
      quantity,
      price,
      targetPrice,
      stopLossPrice,
      trailingJump,
      accounts,
    },
  }
}

function buildSuperPrepared(order, batchId, accountsList) {
  const known = accountMap(accountsList)
  return order.accounts.map(label => {
    const account = known.get(label)
    const payload = dhan.buildSuperOrderPayload(account, {
      ...order,
      correlationId: sanitizeCorrelation(`${batchId}-${label}`),
    })
    return { label, env: dhan.accountEnv(account), payload }
  })
}

async function fanOutSuper(prepared, accountsList) {
  if (STAGGER_MS > 0) {
    const results = []
    for (const item of prepared) {
      results.push(await placeSuperOne(item, accountsList))
      await new Promise(resolve => setTimeout(resolve, STAGGER_MS))
    }
    return results
  }
  return Promise.all(prepared.map(item => placeSuperOne(item, accountsList)))
}

async function placeSuperOne({ label, payload }, accountsList) {
  const started = performance.now()
  try {
    const response = await dhan.placeSuperOrder(accountMap(accountsList).get(label), payload)
    return {
      label,
      ok: true,
      orderId: response?.orderId ?? null,
      orderStatus: response?.orderStatus ?? null,
      latencyMs: Math.round(performance.now() - started),
      payload,
    }
  } catch (err) {
    return {
      label,
      ok: false,
      error: explainOrderError(err, payload),
      errorCode: err.code ?? null,
      latencyMs: Math.round(performance.now() - started),
      payload,
    }
  }
}

function buildPrepared(order, batchId, accountsList) {
  const known = accountMap(accountsList)
  return order.accounts.map(label => {
    const account = known.get(label)
    const payload = dhan.buildOrderPayload(account, {
      ...order,
      correlationId: sanitizeCorrelation(`${batchId}-${label}`),
    })
    return { label, env: dhan.accountEnv(account), payload }
  })
}

function tokenExpiry(accessToken) {
  const part = String(accessToken || '').split('.')[1]
  if (!part) return null
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return payload.exp ? new Date(payload.exp * 1000).toISOString() : null
  } catch {
    return null
  }
}

function requireAccounts(accounts, res) {
  if (!Array.isArray(accounts)) {
    res.status(500).json({ error: 'Accounts unavailable' })
    return false
  }
  return true
}

app.use(express.json({ limit: '1mb' }))

// Initialise the database and load accounts for API routes. The static shell
// (login page, assets) stays available even if storage is temporarily down.
app.use('/api', async (_req, _res, next) => {
  try {
    await initDb()
    next()
  } catch (err) {
    next(err)
  }
})

// ---------------------------------------------------------------------------
// Auth: email + password. First run exposes POST /api/auth/setup to create the
// login; after that only /api/auth/login works. Sessions are signed HttpOnly
// cookies; all other /api routes require them.
// ---------------------------------------------------------------------------
// Sign-up is only open for the very first account, when ALLOW_SIGNUP=true, or
// for people who know the SIGNUP_CODE invite code. This keeps a public
// deployment from letting strangers create logins that can place live orders
// with the stored Dhan tokens.
const signupCode = () => String(process.env.SIGNUP_CODE || '')
const signupCodeRequired = () => Boolean(signupCode())
const signupOpen = async () => {
  // Registration is open by default so users can request access; every new
  // account starts as PENDING and requires admin approval before login.
  // Set ALLOW_SIGNUP=false to fully disable new registrations.
  if (String(process.env.ALLOW_SIGNUP).toLowerCase() === 'false') return false
  return true
}

app.get('/api/auth/status', async (_req, res) => {
  res.json({
    hasUsers: await hasUsers(),
    signupOpen: await signupOpen(),
    signupCodeRequired: signupCodeRequired(),
    sessionHours: SESSION_TTL_HOURS,
  })
})

app.post('/api/auth/signup', async (req, res) => {
  try {
    if (!(await signupOpen())) {
      return res.status(403).json({ error: 'Sign-up is closed. Ask the owner for an invite code.' })
    }
    if (signupCodeRequired() && String(req.body?.signupCode || '') !== signupCode()) {
      return res.status(403).json({ error: 'Invalid invite code' })
    }
    const user = await createUserAuth(req.body?.email, req.body?.password, req.body?.userId)
    // First user (admin) is auto-approved and logged in. Everyone else must be
    // approved by an admin before they can sign in.
    if (user.status === 'approved') {
      setSessionCookie(res, createSession(user.email))
      return res.json({ ok: true, approved: true, email: user.email, username: user.username, role: user.role })
    }
    return res.json({
      ok: true,
      approved: false,
      pendingApproval: true,
      email: user.email,
      username: user.username,
      message: 'Account created. Ask the admin to approve your account before signing in.',
    })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.post('/api/auth/login', async (req, res) => {
  const gate = loginAllowed(req)
  if (!gate.ok) {
    return res.status(429).json({ error: `Too many failed attempts. Try again in ${Math.ceil(gate.retryAfterSec / 60)} min.` })
  }
  try {
    const user = await verifyUserAuth(req.body?.identifier ?? req.body?.email, req.body?.password)
    if (!user) {
      recordLoginFailure(req)
      return res.status(401).json({ error: 'Wrong email/user ID or password' })
    }
    recordLoginSuccess(req)
    setSessionCookie(res, createSession(user.email))
    res.json({ ok: true, email: user.email, username: user.username, role: user.role, status: user.status })
  } catch (err) {
    recordLoginFailure(req)
    const status = err.code === 'PENDING_APPROVAL' ? 403 : 401
    return res.status(status).json({ error: err.message, code: err.code || null })
  }
})

app.post('/api/auth/logout', (_req, res) => {
  clearSessionCookie(res)
  res.json({ ok: true })
})

// Everything below requires a signed session (egress-IP diagnostic is public).
app.use('/api', async (req, res, next) => {
  if (req.path === '/egress-ip') return next()
  const session = sessionFromRequest(req)
  if (!session) return res.status(401).json({ error: 'Not signed in' })
  const user = await getUserByEmail(session.email)
  if (!user) {
    clearSessionCookie(res)
    return res.status(401).json({ error: 'Not signed in' })
  }
  if ((user.status || 'approved') !== 'approved') {
    clearSessionCookie(res)
    return res.status(403).json({ error: 'Your account is not approved yet.', code: 'PENDING_APPROVAL' })
  }
  req.user = { id: user.id, email: user.email, username: user.username || null, role: user.role || 'user', status: user.status || 'approved' }
  next()
})

function requireAdmin(req, res) {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' })
    return false
  }
  return true
}

app.get('/api/auth/me', async (req, res) => {
  res.json({ email: req.user.email, username: req.user.username || null, role: req.user.role, status: req.user.status, id: req.user.id })
})

// Choose or change the user ID used to sign in (email still works too).
app.post('/api/auth/username', async (req, res) => {
  try {
    const username = await setUsernameAuth(req.user.email, req.body?.username)
    res.json({ ok: true, username })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// Admin: approve/reject users. Admin-only; does not expose owner Dhan data.
// ---------------------------------------------------------------------------
app.get('/api/admin/users', async (req, res) => {
  if (!requireAdmin(req, res)) return
  const users = await getAllUsers()
  res.json({
    users: users.map(u => ({
      id: u.id,
      email: u.email,
      username: u.username || null,
      role: u.role || 'user',
      status: u.status || 'approved',
      createdAt: u.created_at,
      lastLogin: u.last_login,
      approvedAt: u.approved_at || null,
    })),
  })
})

app.post('/api/admin/users/:id/approve', async (req, res) => {
  if (!requireAdmin(req, res)) return
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'invalid user id' })
  if (id === req.user.id) return res.json({ ok: true, id, status: 'approved' })
  const ok = await approveUser(id, req.user.id)
  res.json({ ok, id, status: 'approved' })
})

app.post('/api/admin/users/:id/reject', async (req, res) => {
  if (!requireAdmin(req, res)) return
  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'invalid user id' })
  if (id === req.user.id) return res.status(400).json({ error: 'cannot reject your own account' })
  const ok = await rejectUser(id)
  res.json({ ok, id, status: 'rejected' })
})

app.post('/api/admin/users/:id/status', async (req, res) => {
  if (!requireAdmin(req, res)) return
  const id = Number(req.params.id)
  const status = String(req.body?.status || '').trim().toLowerCase()
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'invalid user id' })
  if (id === req.user.id && status !== 'approved') return res.status(400).json({ error: 'cannot disable your own account' })
  try {
    const ok = await setUserStatus(id, status)
    res.json({ ok, id, status })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.get('/api/health', async (req, res) => {
  const accounts = await getUserAccounts(req)
  res.json({ ok: true, mode: dhan.getMode(), accounts: accounts.length, proxy: dhan.proxyInfo() })
})

// Diagnostic: shows the outbound IP used to reach Dhan (proxy IP if PROXY_URL is set).
app.get('/api/egress-ip', async (_req, res) => {
  for (const url of ['https://api64.ipify.org?format=json', 'https://api.ipify.org?format=json']) {
    try {
      const r = await dhan.outboundFetch(url, { signal: AbortSignal.timeout(8000) })
      const json = await r.json()
      if (json.ip) return res.json({ ok: true, ip: json.ip, proxy: dhan.proxyInfo() })
    } catch { /* try next endpoint */ }
  }
  res.status(502).json({ error: 'Could not detect outbound IP', proxy: dhan.proxyInfo() })
})

app.get('/api/config', async (req, res) => {
  const accounts = await getUserAccounts(req)
  res.json({
    mode: dhan.getMode(),
    baseUrl: dhan.baseUrl(),
    livePlacementAllowed: dhan.livePlacementAllowed(),
    dryRun: dhan.dryRun(),
    proxy: dhan.proxyInfo(),
    maxQuantity: MAX_QUANTITY,
    staggerMs: STAGGER_MS,
    accounts: publicAccounts(accounts),
  })
})

async function checkOne(account) {
  const out = { label: account.label, clientIdMasked: `••••${account.clientId.slice(-4)}`, errors: [] }

  try {
    const profile = await dhan.getProfile(account)
    out.profile = {
      clientId: profile?.dhanClientId || account.clientId,
      name: profile?.dhanClientName || profile?.clientName || profile?.name || null,
      tokenValidity: profile?.tokenValidity || profile?.expireTime || null,
      activeSegments: profile?.activeSegment || profile?.activeSegments || null,
    }
  } catch (err) {
    out.errors.push(`profile: ${err.message}`)
  }

  try {
    const funds = await dhan.getFundLimits(account)
    out.funds = {
      available: funds?.availabelBalance ?? funds?.availableBalance ?? null,
      withdrawable: funds?.withdrawableBalance ?? null,
    }
  } catch (err) {
    out.errors.push(`funds: ${err.message}`)
  }

  try {
    const ip = await dhan.getIpStatus(account)
    out.ip = {
      detectedIP: ip?.detectedIP || null,
      ipMatchStatus: ip?.ipMatchStatus || null,
      ordersAllowed: typeof ip?.ordersAllowed === 'boolean' ? ip.ordersAllowed : null,
      note: ip?.message || null,
    }
  } catch (err) {
    out.errors.push(`ip: ${err.message}`)
  }

  out.ok = out.errors.length === 0
  return out
}

app.post('/api/accounts/check', async (req, res) => {
  const accounts = await getUserAccounts(req)
  const requested = Array.isArray(req.body?.accounts) ? req.body.accounts.map(String) : []
  const labels = requested.length ? requested : accounts.map(a => a.label)
  const known = accountMap(accounts)

  const results = await Promise.all(
    labels.map(async label => {
      const account = known.get(label)
      if (!account) return { label, ok: false, errors: ['unknown account'] }
      return checkOne(account)
    })
  )

  res.json({ mode: dhan.getMode(), results })
})

app.post('/api/accounts/set-ip', async (req, res) => {
  const { label, ip } = req.body || {}
  if (!label) return res.status(400).json({ error: 'label is required' })
  if (!ip) return res.status(400).json({ error: 'ip is required' })

  const accounts = await getUserAccounts(req)
  const account = accountMap(accounts).get(label)
  if (!account) return res.status(404).json({ error: `account "${label}" not found` })

  try {
    const result = await dhan.setIp(account, ip)
    res.json({ ok: true, result })
  } catch (err) {
    if (err.code === 'DH-905') {
      res.status(502).json({
        error: 'Dhan API error (DH-905): The setIP endpoint may not support programmatic updates. Please whitelist your IP manually in Dhan Web → Profile → Access DhanHQ APIs → IP Setup, then regenerate your access token.',
        code: 'DH-905',
        help: 'https://docs.dhanhq.co/api/v2/authentication/set-ip'
      })
    } else {
      res.status(502).json({ error: err.message, code: err.code })
    }
  }
})

app.post('/api/accounts/connect', async (req, res) => {
  const body = req.body || {}
  const label = String(body.label || '').trim()
  const existing = label ? await (await import('./accounts.js')).getAccount(req.user.id, label) : null
  const clientId = String(body.clientId || existing?.clientId || '').trim()
  const accessToken = String(body.accessToken || '').trim() || existing?.accessToken || ''

  if (!/^\d+$/.test(clientId)) return res.status(400).json({ error: 'Client ID must be numeric' })
  if (accessToken.length < 20) return res.status(400).json({ error: 'Paste the access token to check the connection' })
  if (!validateAccessToken(accessToken)) {
    return res.status(400).json({ error: 'Access token contains invalid characters. Copy it again from Dhan Web — no ₹ symbol or hidden characters.' })
  }

  const account = { label: label || 'check', clientId, accessToken, quantityMultiplier: 1 }

  // Try the requested/stored environment first, then the other one.
  const first = String(body.env || existing?.env || dhan.getMode()).toLowerCase() === 'live' ? 'live' : 'sandbox'
  const envs = [first, first === 'live' ? 'sandbox' : 'live']

  const attempted = []
  let last = null
  for (const env of envs) {
    last = await checkOne({ ...account, env })
    attempted.push({ env, ok: last.ok, errors: last.errors })
    if (last.ok) {
      return res.json({ ...last, env, tokenExpiry: tokenExpiry(accessToken), attempted })
    }
  }

  res.json({
    ...last,
    ok: false,
    env: null,
    tokenExpiry: tokenExpiry(accessToken),
    attempted,
    errors: [
      `Token rejected by both LIVE and SANDBOX.`,
      ...attempted.map(a => `${a.env.toUpperCase()}: ${a.errors.join(' | ')}`),
    ],
  })
})

app.post('/api/accounts', async (req, res) => {
  const body = req.body || {}
  const label = String(body.label || '').trim()
  const clientId = String(body.clientId || '').trim()
  const accessToken = String(body.accessToken || '').trim()
  const quantityMultiplier = body.quantityMultiplier === '' || body.quantityMultiplier === undefined
    ? 1
    : Number(body.quantityMultiplier)
  const env = String(body.env || process.env.DHAN_ENV || 'sandbox').toLowerCase()

  if (!label) return res.status(400).json({ error: 'label is required' })
  if (!/^[a-zA-Z0-9 _.-]{1,40}$/.test(label)) {
    return res.status(400).json({ error: 'label must be 1-40 chars (letters, numbers, space, dot, underscore, dash)' })
  }
  if (!/^\d+$/.test(clientId)) return res.status(400).json({ error: 'clientId must be numeric' })
  if (accessToken.length < 20) return res.status(400).json({ error: 'accessToken looks too short' })
  if (!validateAccessToken(accessToken)) {
    return res.status(400).json({ error: 'accessToken contains invalid characters (non-ASCII). Copy the raw token from Dhan Web — do not include the ₹ symbol or any hidden characters.' })
  }
  if (!Number.isFinite(quantityMultiplier) || quantityMultiplier <= 0) {
    return res.status(400).json({ error: 'quantityMultiplier must be > 0' })
  }
  if (!['sandbox', 'live'].includes(env)) return res.status(400).json({ error: 'env must be sandbox or live' })

  const accounts = await getUserAccounts(req)
  const existing = accounts.find(account => account.label === label)
  const mode = String(body.mode || (existing ? 'update' : 'create')).toLowerCase()
  if (mode === 'create' && existing) {
    return res.status(409).json({ error: `account "${label}" already exists. Pick a different label, or use Edit.` })
  }
  if (mode === 'update' && !existing) {
    return res.status(404).json({ error: `account "${label}" was not found (it may have been removed). Use Add to create it.` })
  }

  try {
    await saveAccount(req.user.id, { label, clientId, accessToken, quantityMultiplier, env })
    const updated = await getUserAccounts(req)
    res.json({ ok: true, accounts: publicAccounts(updated) })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.delete('/api/accounts/:label', async (req, res) => {
  const label = decodeURIComponent(req.params.label)
  const accounts = await getUserAccounts(req)
  if (!accounts.some(account => account.label === label)) {
    return res.status(404).json({ error: `account "${label}" not found` })
  }
  try {
    await removeAccount(req.user.id, label)
    const updated = await getUserAccounts(req)
    res.json({ ok: true, accounts: publicAccounts(updated) })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

app.post('/api/orders/preview', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!requireAccounts(accounts, res)) return
  const { errors, order } = validate(req.body || {}, accounts)
  if (errors.length) return res.status(400).json({ error: errors.join(' · ') })

  const batchId = `mr-${Date.now().toString(36)}`
  res.json({
    id: batchId,
    mode: dhan.getMode(),
    dryRun: dhan.dryRun(),
    order,
    orders: buildPrepared(order, batchId, accounts),
  })
})

function explainOrderError(err, payload) {
  const message = err.message || 'Order failed'
  if (err.code !== 'DH-906') return message
  const allowed = allowedProductsFor(payload.exchangeSegment).join('/')
  return `${message} (sent ${payload.exchangeSegment} · ${payload.productType} · security ${payload.securityId} · qty ${payload.quantity}; ${payload.exchangeSegment} allows ${allowed}, and derivatives need exact lot size)`
}

async function placeOne({ label, payload }, accountsList) {
  const started = performance.now()
  try {
    const response = await dhan.placeOrder(accountMap(accountsList).get(label), payload)
    return {
      label,
      ok: true,
      orderId: response?.orderId ?? null,
      orderStatus: response?.orderStatus ?? null,
      latencyMs: Math.round(performance.now() - started),
      payload,
    }
  } catch (err) {
    return {
      label,
      ok: false,
      error: explainOrderError(err, payload),
      errorCode: err.code ?? null,
      latencyMs: Math.round(performance.now() - started),
      payload,
    }
  }
}

async function fanOut(prepared, accountsList) {
  if (STAGGER_MS > 0) {
    const results = []
    for (const item of prepared) {
      results.push(await placeOne(item, accountsList))
      await new Promise(resolve => setTimeout(resolve, STAGGER_MS))
    }
    return results
  }
  return Promise.all(prepared.map(item => placeOne(item, accountsList)))
}

app.post('/api/orders/place', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!requireAccounts(accounts, res)) return
  const body = req.body || {}
  if (body.confirm !== true) {
    return res.status(400).json({ error: 'confirm: true is required to place orders' })
  }

  const { errors, order } = validate(body, accounts)
  if (errors.length) return res.status(400).json({ error: errors.join(' · ') })

  const liveSelected = order.accounts
    .map(label => accountMap(accounts).get(label))
    .filter(account => dhan.accountEnv(account) === 'live')

  if (liveSelected.length && !dhan.livePlacementAllowed()) {
    return res.status(403).json({
      error: `Live order blocked. ${liveSelected.map(a => a.label).join(', ')} use LIVE tokens. Set ALLOW_LIVE=true to allow real orders.`,
      liveAccounts: liveSelected.map(a => a.label),
    })
  }

  const batchId = `mr-${Date.now().toString(36)}`
  const createdAt = new Date().toISOString()
  const mode = dhan.getMode()
  const prepared = buildPrepared(order, batchId, accounts)

  if (dhan.dryRun()) {
    const batch = {
      id: batchId, createdAt, mode, dryRun: true, order,
      results: prepared.map(item => ({ label: item.label, ok: null, dryRun: true, payload: item.payload })),
    }
    await appendBatch(req.user.id, batch)
    return res.json(batch)
  }

  const results = await fanOut(prepared, accounts)
  const batch = { id: batchId, createdAt, mode, order, results }
  await appendBatch(req.user.id, batch)
  res.json(batch)
})

app.post('/api/positions', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!requireAccounts(accounts, res)) return
  const requested = Array.isArray(req.body?.accounts) ? req.body.accounts.map(String) : []
  const labels = requested.length ? [...new Set(requested)] : accounts.map(a => a.label)
  const known = accountMap(accounts)

  const results = await Promise.all(
    labels.map(async label => {
      const account = known.get(label)
      if (!account) return { label, ok: false, error: 'unknown account', positions: [] }
      try {
        const raw = await dhan.getPositions(account)
        const list = Array.isArray(raw) ? raw : (raw?.data || [])
        const positions = list
          .map(p => {
            const netQty = Number(p.netQty ?? p.net_qty ?? 0)
            const realized = Number(p.realizedProfit ?? p.realized_profit ?? 0)
            const unrealized = Number(p.unrealizedProfit ?? p.unrealized_profit ?? 0)
            return {
              exchangeSegment: p.exchangeSegment || p.exchange_segment || '',
              productType: p.productType || p.product_type || '',
              securityId: String(p.securityId ?? p.security_id ?? ''),
              tradingSymbol: p.tradingSymbol || p.trading_symbol || p.securityId || '',
              positionType: p.positionType || p.position_type || (netQty > 0 ? 'LONG' : netQty < 0 ? 'SHORT' : 'CLOSED'),
              netQty,
              buyAvg: Number(p.buyAvg ?? p.buy_avg ?? 0),
              sellAvg: Number(p.sellAvg ?? p.sell_avg ?? 0),
              buyQty: Number(p.buyQty ?? p.dayBuyQty ?? p.buy_qty ?? 0),
              sellQty: Number(p.sellQty ?? p.daySellQty ?? p.sell_qty ?? 0),
              realizedProfit: Number.isFinite(realized) ? realized : 0,
              unrealizedProfit: Number.isFinite(unrealized) ? unrealized : 0,
              carryForwardBuyQty: Number(p.carryForwardBuyQty ?? 0),
              carryForwardSellQty: Number(p.carryForwardSellQty ?? 0),
            }
          })
          .filter(p => p.netQty !== 0 || p.buyQty !== 0 || p.sellQty !== 0 || p.realizedProfit !== 0 || p.unrealizedProfit !== 0)

        const totalRealized = positions.reduce((s, p) => s + p.realizedProfit, 0)
        const totalUnrealized = positions.reduce((s, p) => s + p.unrealizedProfit, 0)
        return {
          label,
          env: dhan.accountEnv(account),
          ok: true,
          positions,
          totals: {
            realized: totalRealized,
            unrealized: totalUnrealized,
            mtm: totalRealized + totalUnrealized,
            count: positions.length,
          },
        }
      } catch (err) {
        return { label, ok: false, error: err.message, code: err.code || null, positions: [] }
      }
    })
  )

  const totals = {
    realized: results.reduce((s, r) => s + (r.totals?.realized || 0), 0),
    unrealized: results.reduce((s, r) => s + (r.totals?.unrealized || 0), 0),
  }
  totals.mtm = totals.realized + totals.unrealized

  res.json({ at: new Date().toISOString(), results, totals })
})

app.post('/api/orders/status', async (req, res) => {
  const rows = Array.isArray(req.body?.orders) ? req.body.orders.slice(0, 25) : []
  if (rows.length === 0) return res.status(400).json({ error: 'orders array is required' })

  const accounts = await getUserAccounts(req)
  const known = accountMap(accounts)
  const orderBookCache = new Map()

  const shape = (row, order) => ({
    label: row.label,
    orderId: row.orderId,
    batchId: row.batchId || null,
    ok: true,
    status: order?.orderStatus ?? order?.order_status ?? null,
    filledQty: order?.filledQty ?? order?.filled_quantity ?? null,
    remainingQty: order?.remainingQuantity ?? order?.remaining_quantity ?? null,
    avgPrice: order?.averageTradedPrice ?? order?.average_traded_price ?? null,
  })

  const results = await Promise.all(
    rows.map(async row => {
      const account = known.get(String(row.label))
      if (!account || !row.orderId) {
        return { label: row.label, orderId: row.orderId, batchId: row.batchId || null, ok: false, error: 'unknown account or orderId' }
      }
      const id = String(row.orderId)
      const correlationId = String(row.correlationId || '').trim()
      const errors = []

      // 1) Direct lookup by order ID.
      try {
        const order = await dhan.getOrder(account, id)
        if (order?.orderStatus || order?.order_status) {
          console.log(`[status] getOrder ${id} -> ${order.orderStatus ?? order.order_status}`)
          return shape(row, order)
        }
        errors.push(`getOrder ${id}: no orderStatus in response`)
      } catch (err) {
        errors.push(`getOrder ${id}: ${err.message}`)
      }

      // 2) Day's order book (GET /orders) — also matches by correlationId.
      try {
        if (!orderBookCache.has(row.label)) orderBookCache.set(row.label, dhan.getOrders(account))
        const list = await orderBookCache.get(row.label)
        const orders = Array.isArray(list) ? list : (list?.data || [])
        const match = orders.find(o =>
          String(o?.orderId ?? o?.order_id) === id ||
          (correlationId && String(o?.correlationId ?? '') === correlationId)
        )
        if (match && (match.orderStatus || match.order_status)) {
          console.log(`[status] orderBook ${id} -> ${match.orderStatus ?? match.order_status}`)
          return shape(row, match)
        }
        errors.push(`orderBook: ${correlationId ? 'correlationId ' + correlationId + ' ' : ''}not found`)
      } catch (err) {
        errors.push(`orderBook: ${err.message}`)
      }

      // 3) Lookup by correlation ID (Dhan keeps status under external ID).
      if (correlationId) {
        try {
          const order = await dhan.getOrderByCorrelationId(account, correlationId)
          if (order?.orderStatus || order?.order_status) {
            console.log(`[status] correlation ${id} -> ${order.orderStatus ?? order.order_status}`)
            return shape(row, order)
          }
          errors.push(`correlationId ${correlationId}: no orderStatus`)
        } catch (err) {
          errors.push(`correlationId ${correlationId}: ${err.message}`)
        }
      }

      console.log(`[status] failed ${id}: ${errors.join(' | ')}`)
      return {
        label: row.label,
        orderId: row.orderId,
        batchId: row.batchId || null,
        ok: false,
        notFound: errors.every(e => e.includes('not found')),
        error: errors.join(' | '),
      }
    })
  )

  // Persist live status back into the batch log so "Recent batches" shows the
  // real Dhan status (e.g. CANCELLED after the user cancels an order), not the
  // original TRANSIT/PENDING snapshot from placement time.
  const byBatch = new Map()
  for (const update of results) {
    if (update.ok && update.batchId) {
      if (!byBatch.has(update.batchId)) byBatch.set(update.batchId, [])
      byBatch.get(update.batchId).push(update)
    }
  }
  for (const [batchId, updates] of byBatch) {
    const [batch] = (await listBatches(req.user.id, 200)).filter(b => b.id === batchId)
    if (!batch || !Array.isArray(batch.results)) continue
    let changed = false
    for (const update of updates) {
      for (const row of batch.results) {
        if (String(row.label) === String(update.label) && String(row.orderId) === String(update.orderId)) {
          if (row.orderStatus !== update.status || row.filledQty !== update.filledQty) changed = true
          row.orderStatus = update.status ?? row.orderStatus
          row.filledQty = update.filledQty
          row.remainingQty = update.remainingQty
          row.avgPrice = update.avgPrice
          row.statusCheckedAt = new Date().toISOString()
        }
      }
    }
    if (changed) await saveBatch(req.user.id, batch)
  }

  res.json({ results })
})

app.post('/api/orders/cancel', async (req, res) => {
  const body = req.body || {}
  if (body.confirm !== true) return res.status(400).json({ error: 'confirm: true is required to cancel an order' })
  const label = String(body.label || '')
  const orderId = String(body.orderId || '').trim()
  if (!label || !/^\d+$/.test(orderId)) return res.status(400).json({ error: 'label and numeric orderId are required' })

  const accounts = await getUserAccounts(req)
  const account = accountMap(accounts).get(label)
  if (!account) return res.status(404).json({ error: 'unknown account' })

  try {
    await dhan.cancelOrder(account, orderId)
    res.json({ ok: true, label, orderId })
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message, errorCode: err.code ?? null })
  }
})

const ACTIVE_ORDER_STATUSES = new Set(['PENDING', 'TRANSIT', 'PART_TRADED'])
const MODIFIABLE_ORDER_TYPES = new Set(['LIMIT', 'STOP_LOSS', 'STOP_LOSS_MARKET'])

function normalizeDhanOrder(label, o) {
  return {
    label,
    orderId: String(o.orderId ?? ''),
    correlationId: o.correlationId || '',
    securityId: String(o.securityId ?? ''),
    tradingSymbol: o.tradingSymbol || '',
    exchangeSegment: o.exchangeSegment || '',
    productType: o.productType || '',
    transactionType: o.transactionType || '',
    orderType: o.orderType || '',
    orderStatus: o.orderStatus || '',
    quantity: Number(o.quantity ?? 0),
    filledQty: Number(o.filledQty ?? 0),
    disclosedQuantity: Number(o.disclosedQuantity ?? 0),
    price: Number(o.price ?? 0),
    triggerPrice: Number(o.triggerPrice ?? 0),
    validity: o.validity || 'DAY',
    legName: o.legName || null,
  }
}

// Chart overlay: open orders (including SL / target orders) for the selected
// security, used to draw draggable price lines.
app.get('/api/orders/open', async (req, res) => {
  const accounts = await getUserAccounts(req)
  const requested = String(req.query.accounts || '').split(',').map(s => s.trim()).filter(Boolean)
  const selected = requested.length
    ? accounts.filter(a => requested.includes(a.label))
    : accounts
  const securityId = String(req.query.securityId || '').trim()

  const out = await Promise.all(selected.map(async account => {
    try {
      const raw = await dhan.getOrders(account)
      const list = Array.isArray(raw) ? raw : (raw?.data || [])
      return {
        orders: list
          .filter(o => ACTIVE_ORDER_STATUSES.has(String(o.orderStatus || '').toUpperCase()))
          .filter(o => !securityId || String(o.securityId ?? '') === securityId)
          .map(o => normalizeDhanOrder(account.label, o)),
      }
    } catch (err) {
      return { orders: [], error: `${account.label}: ${err.message}` }
    }
  }))

  res.json({
    orders: out.flatMap(x => x.orders),
    errors: out.map(x => x.error).filter(Boolean),
  })
})

// Drag a BUY/SELL/SL line on the chart to modify its price / trigger price.
app.post('/api/orders/modify', async (req, res) => {
  const body = req.body || {}
  if (body.confirm !== true) return res.status(400).json({ error: 'confirm: true is required to modify an order' })
  const label = String(body.label || '')
  const orderId = String(body.orderId || '').trim()
  const newPrice = Number(body.price)
  const newQty = Number(body.quantity)
  if (!label || !/^\d+$/.test(orderId)) return res.status(400).json({ error: 'label and numeric orderId are required' })
  if (!(newPrice > 0)) return res.status(400).json({ error: 'price must be greater than 0' })
  if (newQty && (!Number.isInteger(newQty) || newQty < 1)) return res.status(400).json({ error: 'quantity must be a positive whole number' })

  const accounts = await getUserAccounts(req)
  const account = accountMap(accounts).get(label)
  if (!account) return res.status(404).json({ error: 'unknown account' })

  const liveSelected = dhan.accountEnv(account) === 'live'
  if (liveSelected && !dhan.livePlacementAllowed()) {
    return res.status(403).json({ error: 'Live order modification blocked. Set ALLOW_LIVE=true to allow real orders.' })
  }

  try {
    let order
    try {
      order = await dhan.getOrder(account, orderId)
    } catch {
      const raw = await dhan.getOrders(account)
      const list = Array.isArray(raw) ? raw : (raw?.data || [])
      order = list.find(o => String(o.orderId ?? '') === orderId)
    }
    if (!order) return res.status(404).json({ error: `Order ${orderId} not found in Dhan order book` })
    const orderType = String(order.orderType || '').toUpperCase()
    if (!MODIFIABLE_ORDER_TYPES.has(orderType)) {
      return res.status(400).json({ error: `Cannot modify price of ${orderType} order ${orderId}; cancel and re-place it instead` })
    }
    const isStop = orderType !== 'LIMIT'
    const payload = {
      orderId,
      orderType,
      legName: order.legName || null,
      quantity: newQty && newQty > 0 ? newQty : Number(order.quantity),
      price: isStop ? Number(order.price || 0) : newPrice,
      disclosedQuantity: Number(order.disclosedQuantity || 0),
      triggerPrice: isStop ? newPrice : Number(order.triggerPrice || 0),
      validity: order.validity || 'DAY',
    }
    const response = await dhan.modifyOrder(account, orderId, payload)
    res.json({ ok: true, label, orderId, orderType, price: newPrice, quantity: payload.quantity, response })
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message, errorCode: err.code ?? null })
  }
})

app.get('/api/orders/log', async (req, res) => {
  const limit = Number(req.query.limit) || 20
  res.json({ batches: await listBatches(req.user.id, limit) })
})

// Super Order endpoints
app.post('/api/super-orders/preview', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!requireAccounts(accounts, res)) return
  const { errors, order } = validateSuperOrder(req.body || {}, accounts)
  if (errors.length) return res.status(400).json({ error: errors.join(' · ') })

  const batchId = `so-${Date.now().toString(36)}`
  res.json({
    id: batchId,
    mode: dhan.getMode(),
    dryRun: dhan.dryRun(),
    order,
    orders: buildSuperPrepared(order, batchId, accounts),
  })
})

app.post('/api/super-orders/place', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!requireAccounts(accounts, res)) return
  const body = req.body || {}
  if (body.confirm !== true) {
    return res.status(400).json({ error: 'confirm: true is required to place super orders' })
  }

  const { errors, order } = validateSuperOrder(body, accounts)
  if (errors.length) return res.status(400).json({ error: errors.join(' · ') })

  const liveSelected = order.accounts
    .map(label => accountMap(accounts).get(label))
    .filter(account => dhan.accountEnv(account) === 'live')

  if (liveSelected.length && !dhan.livePlacementAllowed()) {
    return res.status(403).json({
      error: `Live super order blocked. ${liveSelected.map(a => a.label).join(', ')} use LIVE tokens. Set ALLOW_LIVE=true to allow real orders.`,
      liveAccounts: liveSelected.map(a => a.label),
    })
  }

  const batchId = `so-${Date.now().toString(36)}`
  const createdAt = new Date().toISOString()
  const mode = dhan.getMode()
  const prepared = buildSuperPrepared(order, batchId, accounts)

  if (dhan.dryRun()) {
    const batch = { id: batchId, createdAt, mode, dryRun: true, order, results: prepared.map(item => ({ label: item.label, ok: null, dryRun: true, payload: item.payload })) }
    await appendBatch(req.user.id, batch)
    return res.json(batch)
  }

  const results = await fanOutSuper(prepared, accounts)
  const batch = { id: batchId, createdAt, mode, order, results }
  await appendBatch(req.user.id, batch)
  res.json(batch)
})

app.get('/api/super-orders', async (req, res) => {
  const accounts = await getUserAccounts(req)
  const requested = Array.isArray(req.body?.accounts) ? req.body.accounts.map(String) : []
  const labels = requested.length ? [...new Set(requested)] : accounts.map(a => a.label)
  const known = accountMap(accounts)

  const results = await Promise.all(
    labels.map(async label => {
      const account = known.get(label)
      if (!account) return { label, ok: false, error: 'unknown account', orders: [] }
      try {
        const raw = await dhan.getSuperOrders(account)
        const list = Array.isArray(raw) ? raw : (raw?.data || [])
        return { label, ok: true, orders: list }
      } catch (err) {
        return { label, ok: false, error: err.message, code: err.code || null, orders: [] }
      }
    })
  )
  res.json({ at: new Date().toISOString(), results })
})

app.put('/api/super-orders/:orderId', async (req, res) => {
  const orderId = req.params.orderId
  const { label, ...payload } = req.body || {}
  if (!label) return res.status(400).json({ error: 'label is required' })

  const accounts = await getUserAccounts(req)
  const account = accountMap(accounts).get(label)
  if (!account) return res.status(404).json({ error: `account "${label}" not found` })

  try {
    const result = await dhan.modifySuperOrder(account, orderId, payload)
    res.json({ ok: true, result })
  } catch (err) {
    res.status(502).json({ error: err.message, code: err.code })
  }
})

app.get('/api/instruments/search', async (req, res) => {
  const query = String(req.query.q || '').trim()
  if (query.length < 1) return res.json({ results: [] })
  try {
    const results = await searchInstruments(query, {
      exchange: req.query.exchange ? String(req.query.exchange) : undefined,
      limit: Math.max(1, Math.min(Number(req.query.limit) || 20, 50)),
    })
    res.json({ results })
  } catch (err) {
    res.status(502).json({ error: err.message })
  }
})

const quoteCache = new Map()
const QUOTE_TTL_MS = 1500

const toNumber = value => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function normalizeQuote(entry) {
  if (!entry || typeof entry !== 'object') return null
  const rawLtp = toNumber(entry.last_price ?? entry.lastPrice ?? entry.ltp)
  const prevClose = toNumber(entry.ohlc?.close ?? entry.prev_close ?? entry.close)
  const ltp = rawLtp && rawLtp > 0 ? rawLtp : (prevClose && prevClose > 0 ? prevClose : null)
  if (ltp === null) return null
  const change = rawLtp && rawLtp > 0 && prevClose ? rawLtp - prevClose : null
  const pct = rawLtp && rawLtp > 0 && prevClose ? (change / prevClose) * 100 : null
  return {
    ltp,
    prevClose,
    change,
    pct,
    volume: toNumber(entry.volume),
    oi: toNumber(entry.oi),
    stale: !(rawLtp && rawLtp > 0),
  }
}

app.post('/api/quotes', async (req, res) => {
  const accounts = await getUserAccounts(req)
  const body = req.body || {}
  const segment = String(body.segment || 'NSE_FNO').toUpperCase()
  if (!dhan.QUOTE_SEGMENTS.includes(segment)) {
    return res.status(400).json({ error: 'unsupported exchange segment for quotes' })
  }

  const ids = [...new Set(
    (Array.isArray(body.securityIds) ? body.securityIds : [])
      .map(String)
      .filter(id => /^\d+$/.test(id))
  )]
  if (ids.length === 0) return res.status(400).json({ error: 'securityIds is required' })
  if (ids.length > 1000) return res.status(400).json({ error: 'maximum 1000 securityIds per request' })

  const known = accountMap(accounts)
  const requested = body.account ? String(body.account) : null
  if (requested && !known.has(requested)) {
    return res.status(400).json({ error: `unknown account: ${requested}` })
  }

  const labels = [...new Set([
    requested,
    ...accounts.filter(account => account.env === 'live').map(account => account.label),
    ...accounts.map(account => account.label),
  ].filter(Boolean))]

  const errors = []
  for (const label of labels) {
    const account = known.get(label)
    if (!account) continue

    const key = `${account.clientId}|${segment}|${ids.join(',')}`
    const hit = quoteCache.get(key)
    const now = Date.now()

    try {
      let raw
      if (hit && now - hit.at < QUOTE_TTL_MS) {
        raw = hit.value
      } else {
        raw = await dhan.getQuotes(account, segment, ids)
        quoteCache.set(key, { at: now, value: raw })
        if (quoteCache.size > 60) {
          const oldest = [...quoteCache.entries()].sort((a, b) => a[1].at - b[1].at)[0]
          quoteCache.delete(oldest[0])
        }
      }

      const quotes = {}
      for (const id of ids) {
        const normalized = normalizeQuote(raw?.[id])
        if (normalized) quotes[id] = normalized
      }

      return res.json({ segment, account: label, at: new Date().toISOString(), quotes })
    } catch (err) {
      errors.push({ label, code: err.code || null, message: err.message })
    }
  }

  if (errors.some(item => item.code === 'DH-806')) {
    return res.status(409).json({
      code: 'DATA_PLAN',
      error: 'Dhan Data API is not subscribed. Subscribe at web.dhan.co → Profile → Get Trading & Data APIs → Data APIs, then regenerate the access token.',
      errors,
    })
  }

  res.status(502).json({
    code: errors[0]?.code || null,
    error: errors[0]?.message || 'Could not fetch quotes',
    errors,
  })
})

app.get('/api/instruments/index-meta', async (_req, res) => {
  try {
    res.json({ underlyings: await getIndexMeta() })
  } catch (err) {
    res.status(502).json({ error: err.message })
  }
})

app.get('/api/instruments/index-chain', async (req, res) => {
  const underlying = String(req.query.underlying || '')
  const expiry = String(req.query.expiry || '')
  try {
    res.json(await getIndexChain(underlying, expiry))
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// Chart candles (uses user's Dhan account token only; no third-party chart feed)
app.post('/api/charts/candles', async (req, res) => {
  const accounts = await getUserAccounts(req)
  if (!accounts.length) return res.status(400).json({ error: 'Add a Dhan account first to load charts.' })

  const body = req.body || {}
  const securityId = String(body.securityId || '').trim()
  const exchangeSegment = String(body.exchangeSegment || 'NSE_EQ').toUpperCase()
  const instrument = String(body.instrument || 'EQUITY').toUpperCase()
  const interval = String(body.interval || '15').toUpperCase()
  if (!/^\d+$/.test(securityId)) return res.status(400).json({ error: 'securityId is required' })

  const allowed = new Set(['1','2','3','15','30','60','1D','1W','1M'])
  if (!allowed.has(interval)) return res.status(400).json({ error: 'Unsupported interval' })

  const now = new Date()
  const istOffsetMs = 330 * 60 * 1000
  const istNow = new Date(now.getTime() + istOffsetMs)
  const fmt = (d) => new Date(d.getTime()).toISOString().slice(0, 10)
  const toDate = fmt(istNow)

  let mode = 'intraday'
  let fromDate = toDate
  let intradayInterval = '1'
  let aggregate = null

  // 1m/2m/3m use Dhan's native 1m intraday; 2m/3m are aggregated server-side.
  if (interval === '1' || interval === '2' || interval === '3') {
    mode = 'intraday'
    intradayInterval = '1'
    fromDate = fmt(new Date(istNow.getTime() - 10 * 24 * 60 * 60 * 1000))
    if (interval === '2') aggregate = 2
    if (interval === '3') aggregate = 3
  } else if (interval === '15' || interval === '30' || interval === '60') {
    mode = 'intraday'
    intradayInterval = interval
    fromDate = fmt(new Date(istNow.getTime() - 10 * 24 * 60 * 60 * 1000))
  } else if (interval === '1D') {
    mode = 'historical'
    fromDate = fmt(new Date(istNow.getTime() - 365 * 24 * 60 * 60 * 1000))
  } else if (interval === '1W') {
    mode = 'historical'
    fromDate = fmt(new Date(istNow.getTime() - 730 * 24 * 60 * 60 * 1000))
    aggregate = 'week'
  } else if (interval === '1M') {
    mode = 'historical'
    fromDate = fmt(new Date(istNow.getTime() - 1825 * 24 * 60 * 60 * 1000))
    aggregate = 'month'
  }

  const payload = mode === 'historical'
    ? { securityId, exchangeSegment, instrument, expiryCode: 0, oi: false, fromDate, toDate }
    : { securityId, exchangeSegment, instrument, interval: intradayInterval, oi: false, fromDate, toDate }

  const ordered = [...accounts.filter(a => a.env === 'live'), ...accounts.filter(a => a.env !== 'live')]
  const errors = []
  for (const account of ordered) {
    try {
      const raw = mode === 'historical'
        ? await dhan.getHistoricalCandles(account, payload)
        : await dhan.getIntradayCandles(account, payload)
      let candles = normalizeCandles(raw)
      if (aggregate === 'week') candles = aggregateCandles(candles, 'week')
      else if (aggregate === 'month') candles = aggregateCandles(candles, 'month')
      else if (typeof aggregate === 'number' && aggregate > 1) candles = aggregateByMinutes(candles, aggregate)
      return res.json({ ok: true, mode, interval, securityId, exchangeSegment, instrument, account: account.label, candles })
    } catch (err) {
      errors.push({ label: account.label, code: err.code || null, message: err.message })
    }
  }
  return res.status(502).json({ error: errors[0]?.message || 'Could not load chart data', code: errors[0]?.code || null, errors })
})

function normalizeCandles(raw) {
  if (!raw || typeof raw !== 'object') return []
  let out = []
  if (Array.isArray(raw)) {
    out = raw.map(c => {
      if (Array.isArray(c)) return { t: Number(c[0]), o: +c[1], h: +c[2], l: +c[3], c: +c[4], v: +(c[5]||0) }
      return { t: Number(c.timestamp || c.time || c.start_Time), o: +(c.open ?? c.o), h: +(c.high ?? c.h), l: +(c.low ?? c.l), c: +(c.close ?? c.c), v: +(c.volume ?? c.v ?? 0) }
    })
  } else {
    const t = raw.timestamp || raw.time || raw.t || []
    const o = raw.open || raw.o || []
    const h = raw.high || raw.h || []
    const l = raw.low || raw.l || []
    const c = raw.close || raw.c || []
    const v = raw.volume || raw.v || []
    const n = Math.min(t.length, o.length, h.length, l.length, c.length)
    for (let i = 0; i < n; i++) out.push({ t: Number(t[i]), o: +o[i], h: +h[i], l: +l[i], c: +c[i], v: +(v[i] || 0) })
  }
  return out
    .filter(x => Number.isFinite(x.c) && Number.isFinite(x.t))
    .map(x => ({ ...x, t: x.t > 1e12 ? Math.floor(x.t/1000) : x.t }))
    .sort((a,b) => a.t - b.t)
}

function aggregateCandles(candles, bucket) {
  if (!candles.length) return []
  const out = []
  let cur = null
  let curKey = null
  for (const c of candles) {
    const d = new Date(c.t * 1000)
    let key
    if (bucket === 'month') {
      key = `${d.getUTCFullYear()}-${d.getUTCMonth()}`
    } else {
      // week bucket (ISO-ish): use Monday-based week key
      const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()))
      const wd = (day.getUTCDay() + 6) % 7
      day.setUTCDate(day.getUTCDate() - wd)
      key = day.toISOString().slice(0,10)
    }
    if (key !== curKey) {
      if (cur) out.push(cur)
      cur = { t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 }
      curKey = key
    } else {
      cur.h = Math.max(cur.h, c.h)
      cur.l = Math.min(cur.l, c.l)
      cur.c = c.c
      cur.v = (cur.v || 0) + (c.v || 0)
      // keep first candle's t as bucket start
    }
  }
  if (cur) out.push(cur)
  return out
}

// Aggregate 1m candles into N-minute buckets (e.g. 2m, 3m).
// Buckets are time-aligned: floor(t / (N*60)) * (N*60).
function aggregateByMinutes(candles, n) {
  if (!candles.length || n <= 1) return candles
  const bucketMs = n * 60 * 1000
  const out = []
  let cur = null
  for (const c of candles) {
    const key = Math.floor(c.t / (n * 60)) * (n * 60)
    if (cur === null || cur.t !== key) {
      if (cur) out.push(cur)
      cur = { t: key, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v || 0 }
    } else {
      cur.h = Math.max(cur.h, c.h)
      cur.l = Math.min(cur.l, c.l)
      cur.c = c.c
      cur.v = (cur.v || 0) + (c.v || 0)
    }
  }
  if (cur) out.push(cur)
  return out
}

// Page-level gate: the dashboard needs a session; the login page is shown otherwise.
app.use((req, res, next) => {
  const page = req.path === '/' ? '/index.html' : req.path
  const authed = Boolean(sessionFromRequest(req))
  if (page === '/index.html' && !authed) return res.redirect('/login.html')
  if (page === '/login.html' && authed) return res.redirect('/')
  next()
})

app.use(express.static(path.join(__dirname, '../public')))

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body' })
  }
  res.status(500).json({ error: err?.message || 'Server error' })
})

// When running under Vercel the platform invokes the exported app directly.
// Locally (and on a VPS) we start a normal HTTP listener.
if (!process.env.VERCEL) {
  app.listen(PORT, HOST, () => {
    const mode = dhan.getMode()
    console.log(`Dhan order router on http://${HOST}:${PORT}`)
    console.log(`Mode: ${mode.toUpperCase()} (${dhan.baseUrl()})`)
    if (mode === 'live' && !dhan.livePlacementAllowed()) {
      console.log('Live placement is BLOCKED until ALLOW_LIVE=true')
    }
  })
}

export default app

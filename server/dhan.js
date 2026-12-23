const LIVE_BASE = 'https://api.dhan.co/v2'
const SANDBOX_BASE = 'https://sandbox.dhan.co/v2'

export function getMode() {
  return String(process.env.DHAN_ENV || 'sandbox').toLowerCase() === 'live' ? 'live' : 'sandbox'
}

export function baseUrl() {
  return getMode() === 'live' ? LIVE_BASE : SANDBOX_BASE
}

export function baseUrlFor(account) {
  if (account?.env === 'live') return LIVE_BASE
  if (account?.env === 'sandbox') return SANDBOX_BASE
  return baseUrl()
}

export function accountEnv(account) {
  if (account?.env === 'live') return 'live'
  if (account?.env === 'sandbox') return 'sandbox'
  return getMode()
}

export function livePlacementAllowed() {
  return process.env.ALLOW_LIVE === 'true'
}

export function dryRun() {
  return process.env.DRY_RUN === 'true'
}

export class DhanError extends Error {
  constructor(message, { status, code } = {}) {
    super(message)
    this.name = 'DhanError'
    this.status = status
    this.code = code
  }
}

async function dhanFetch(account, method, endpoint, body, extraHeaders = {}) {
  let res
  try {
    // HTTP headers must be latin-1 / ASCII. Sanitize any header value that
    // might contain non-ASCII characters (e.g. ₹ in a copy-pasted token).
    const safeHeaders = {}
    for (const [key, value] of Object.entries({
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'access-token': account.accessToken,
      ...extraHeaders,
    })) {
      safeHeaders[key] = String(value ?? '').replace(/[^\x00-\x7F]/g, '')
    }
    res = await fetch(`${baseUrlFor(account)}${endpoint}`, {
      method,
      headers: safeHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    throw new DhanError(`Network error: ${err?.message || err}`)
  }

  const text = await res.text()
  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }

  if (!res.ok) {
    const dataCode = json?.data && typeof json.data === 'object' && !Array.isArray(json.data)
      ? Object.keys(json.data)[0]
      : null
    const dataMessage = dataCode ? json.data[dataCode] : null
    const message =
      json?.errorMessage ||
      json?.error ||
      json?.message ||
      dataMessage ||
      text.slice(0, 300) ||
      `HTTP ${res.status}`
    const code = json?.errorCode ||
      (dataCode && /^\d{3}$/.test(String(dataCode)) ? `DH-${dataCode}` : null)
    throw new DhanError(String(message).trim(), { status: res.status, code })
  }

  return json
}

export function buildOrderPayload(account, order) {
  const multiplied = Number(order.quantity) * account.quantityMultiplier
  const quantity = Math.max(1, Math.floor(multiplied))

  const payload = {
    dhanClientId: account.clientId,
    correlationId: order.correlationId,
    transactionType: order.transactionType,
    exchangeSegment: order.exchangeSegment,
    productType: order.productType,
    orderType: order.orderType,
    validity: order.validity || 'DAY',
    securityId: String(order.securityId),
    quantity,
    price: order.orderType === 'LIMIT' ? Number(order.price) : 0,
  }

  if (order.triggerPrice !== undefined && order.triggerPrice !== null && order.triggerPrice !== '') {
    payload.triggerPrice = Number(order.triggerPrice)
  }

  return payload
}

export function buildSuperOrderPayload(account, order) {
  const multiplied = Number(order.quantity) * account.quantityMultiplier
  const quantity = Math.max(1, Math.floor(multiplied))

  const payload = {
    dhanClientId: account.clientId,
    correlationId: order.correlationId,
    transactionType: order.transactionType,
    exchangeSegment: order.exchangeSegment,
    productType: order.productType,
    orderType: order.orderType,
    validity: order.validity || 'DAY',
    securityId: String(order.securityId),
    quantity,
    price: order.orderType === 'LIMIT' ? Number(order.price) : 0,
    targetPrice: Number(order.targetPrice),
    stopLossPrice: Number(order.stopLossPrice),
    trailingJump: Number(order.trailingJump || 0),
  }
  return payload
}

export const QUOTE_SEGMENTS = ['NSE_EQ', 'NSE_FNO', 'BSE_EQ', 'BSE_FNO', 'MCX_COMM', 'IDX_I']

export async function getQuotes(account, segment, securityIds) {
  const ids = [...new Set(securityIds.map(v => String(v).trim()).filter(id => /^\d+$/.test(id)))]
    .slice(0, 1000)
    .map(id => Number(id))
  if (ids.length === 0) return {}

  const json = await dhanFetch(
    account,
    'POST',
    '/marketfeed/quote',
    { [segment]: ids },
    { 'client-id': account.clientId },
  )

  const payload = json?.data
  if (json?.status === 'failed' || (payload && !payload[segment] && typeof payload === 'object')) {
    const [code, message] = Object.entries(payload || {})[0] || []
    if (code && /^\d{3}$/.test(String(code))) {
      throw new DhanError(String(message || 'Market data request failed'), { code: `DH-${code}` })
    }
    throw new DhanError(String(message || 'Market data request failed'))
  }

  return payload?.[segment] || {}
}

export const placeOrder = (account, payload) => dhanFetch(account, 'POST', '/orders', payload)
export const getOrder = (account, orderId) => dhanFetch(account, 'GET', `/orders/${encodeURIComponent(orderId)}`)
export const getFundLimits = account => dhanFetch(account, 'GET', '/fundlimit')
export const getProfile = account => dhanFetch(account, 'GET', '/profile')
export const getIpStatus = account => dhanFetch(account, 'GET', '/ip/getIP')
export const calculateMargin = (account, payload) => dhanFetch(account, 'POST', '/margincalculator', payload)
export const getPositions = account => dhanFetch(account, 'GET', '/positions')
export const setIp = (account, ip) => dhanFetch(account, 'POST', '/ip/setIP', { ip }, { 'client-id': account.clientId })

export const placeSuperOrder = (account, payload) => dhanFetch(account, 'POST', '/super/orders', payload)
export const getSuperOrders = account => dhanFetch(account, 'GET', '/super/orders')
export const modifySuperOrder = (account, orderId, payload) => dhanFetch(account, 'PUT', `/super/orders/${encodeURIComponent(orderId)}`, payload)

export async function getHistoricalCandles(account, payload) {
  return dhanFetch(account, 'POST', '/charts/historical', payload)
}

export async function getIntradayCandles(account, payload) {
  return dhanFetch(account, 'POST', '/charts/intraday', payload)
}

// Dhan OAuth flow: API Key (app_id) + API Secret (app_secret) -> access token.
const AUTH_BASE = 'https://auth.dhan.co'

async function authFetch(method, endpoint, { clientId, apiKey, apiSecret }) {
  const safe = v => String(v ?? '').replace(/[^\x00-\x7F]/g, '')
  let res
  try {
    res = await fetch(`${AUTH_BASE}${endpoint}`, {
      method,
      headers: {
        'Accept': 'application/json',
        'app_id': safe(apiKey),
        'app_secret': safe(apiSecret),
      },
      signal: AbortSignal.timeout(20000),
    })
  } catch (err) {
    throw new DhanError(`Network error: ${err?.message || err}`)
  }
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  if (!res.ok || json?.status === 'failed') {
    throw new DhanError(
      String(json?.errorMessage || json?.error || json?.message || text.slice(0, 300) || `HTTP ${res.status}`).trim(),
      { status: res.status },
    )
  }
  return json
}

export function generateDhanConsent({ clientId, apiKey, apiSecret }) {
  return authFetch('POST', `/app/generate-consent?client_id=${encodeURIComponent(clientId)}`, { clientId, apiKey, apiSecret })
}

export function consumeDhanConsent({ tokenId, apiKey, apiSecret }) {
  return authFetch('GET', `/app/consumeApp-consent?tokenId=${encodeURIComponent(tokenId)}`, { apiKey, apiSecret })
}


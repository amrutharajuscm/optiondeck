const $ = id => document.getElementById(id)
const state = {
  config: null, selected: new Set(), batch: null, indexMeta: [], underlying: 'NIFTY', chain: null, lastEnv: null,
  quotes: {}, quoteIds: [], quoteSegment: null, quoteError: null, quoteAt: null, quoteAccount: null, quoteTimer: null, quotePlanMissing: false,
  spot: {},
  currentLotSize: 1,
  chartGeom: null, chartArm: null, chartHoverY: null, chartOrders: [], chartDrag: null, chartEdit: null, chartZoom: 1,
}
let manualTimer = null

const ALLOWED_SEGMENTS = ['NSE_EQ', 'NSE_FNO', 'BSE_EQ', 'BSE_FNO', 'MCX_COMM']
const EQUITY_SEGMENTS = new Set(['NSE_EQ', 'BSE_EQ'])
const PRODUCTS_BY_SEGMENT = {
  NSE_EQ: ['CNC', 'INTRADAY', 'MARGIN', 'MTF'],
  BSE_EQ: ['CNC', 'INTRADAY', 'MARGIN', 'MTF'],
  NSE_FNO: ['INTRADAY', 'MARGIN'],
  BSE_FNO: ['INTRADAY', 'MARGIN'],
  MCX_COMM: ['INTRADAY', 'MARGIN'],
}

function allowedProducts(segment) {
  return PRODUCTS_BY_SEGMENT[segment] || ['CNC', 'INTRADAY', 'MARGIN', 'MTF']
}

// Picking an option leg after browsing a stock (CNC) would otherwise send
// CNC to a derivative segment, which Dhan rejects with DH-906.
function syncProductForSegment(segment) {
  const select = $('productType')
  const allowed = allowedProducts(segment)
  if (!select || allowed.includes(select.value)) return false
  select.value = EQUITY_SEGMENTS.has(segment) ? 'CNC' : 'INTRADAY'
  return true
}

// In-app confirmation dialog so Cancel always closes the window cleanly
// (native browser confirm() can be missing/hard to dismiss inside a PWA).
let confirmResolver = null

function closeConfirm(result) {
  $('confirmModal').hidden = true
  $('confirmOk').hidden = false
  $('confirmCancel').textContent = 'Cancel'
  const resolve = confirmResolver
  confirmResolver = null
  if (resolve) resolve(result)
}

function askConfirm({ title = 'Confirm', text = '', okLabel = 'Confirm' } = {}) {
  $('confirmTitle').textContent = title
  $('confirmText').textContent = text
  $('confirmOk').textContent = okLabel
  $('confirmOk').hidden = false
  $('confirmCancel').textContent = 'Cancel'
  $('confirmModal').hidden = false
  return new Promise(resolve => { confirmResolver = resolve })
}

// Single-button in-app notice (replaces native alert popups so every window
// after placing an order has a Cancel / Close button that dismisses it).
function showMessage(text, title = 'Notice', closeLabel = 'Cancel') {
  $('confirmTitle').textContent = title
  $('confirmText').textContent = text
  $('confirmOk').hidden = true
  $('confirmCancel').textContent = closeLabel
  $('confirmModal').hidden = false
  return new Promise(resolve => { confirmResolver = resolve })
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    headers: { 'Content-Type': 'application/json' },
    body: options.body,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { error: text }
  }
  if (!res.ok) {
    const err = new Error(json?.error || `HTTP ${res.status}`)
    err.code = json?.code || null
    err.status = res.status
    err.details = json?.errors || null
    if (res.status === 401 && !path.startsWith('/api/auth/')) {
      window.location.href = '/login.html'
    }
    throw err
  }
  return json
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

function money(value) {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return '₹' + n.toLocaleString('en-IN', { maximumFractionDigits: 2 })
}

function table(headers, rows) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>`
}

function showConfigError(message) {
  $('configError').hidden = false
  $('configError').textContent = message
}

function setFormStatus(text, kind = '') {
  const el = $('accountFormStatus')
  el.textContent = text
  el.className = `hint ${kind}`
}

async function loadUser() {
  try {
    const me = await api('/api/auth/me')
    const firstName = (me.username || me.email.split('@')[0].split('.')[0] || 'User')
    const nice = firstName.charAt(0).toUpperCase() + firstName.slice(1)
    $('userName').textContent = nice
    $('welcomeTitle').textContent = `Welcome, ${nice}`
    $('logoutBtn').hidden = false
    state.me = me
    if (me.role === 'admin') {
      $('adminBtn').hidden = false
      $('adminBtn').onclick = () => {
        const panel = $('adminPanel')
        panel.hidden = !panel.hidden
        if (!panel.hidden) loadAdminUsers()
      }
      $('refreshUsersBtn').onclick = loadAdminUsers
    }
  } catch {
    // 401 → api() already sent us to the login page
  }
}

async function loadAdminUsers() {
  const box = $('adminUsers')
  if (!box) return
  box.textContent = 'Loading…'
  try {
    const data = await api('/api/admin/users')
    const users = data.users || []
    if (!users.length) { box.textContent = 'No users.'; return }
    box.innerHTML = `<table class="table"><thead><tr><th>Email / ID</th><th>Role</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>
      ${users.map(u => `
        <tr>
          <td><div>${esc(u.email)}</div><div class="muted small">${esc(u.username || '')}</div></td>
          <td>${esc(u.role)}</td>
          <td><span class="pill ${u.status === 'approved' ? 'ok' : u.status === 'pending' ? 'warn' : 'bad'}">${esc(u.status)}</span></td>
          <td class="muted small">${esc((u.createdAt||'').replace('T',' ').slice(0,16))}</td>
          <td>
            ${u.status !== 'approved' ? `<button class="small-btn" data-approve="${u.id}">Approve</button>` : ''}
            ${u.role !== 'admin' && u.status !== 'rejected' ? `<button class="ghost small-btn" data-reject="${u.id}">${u.status === 'pending' ? 'Reject' : 'Disable'}</button>` : ''}
          </td>
        </tr>`).join('')}
    </tbody></table>`
    box.querySelectorAll('[data-approve]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true
      try { await api(`/api/admin/users/${btn.dataset.approve}/approve`, { method:'POST', body:'{}' }) } catch (e) { showMessage(e.message) }
      loadAdminUsers()
    }))
    box.querySelectorAll('[data-reject]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true
      try { await api(`/api/admin/users/${btn.dataset.reject}/reject`, { method:'POST', body:'{}' }) } catch (e) { showMessage(e.message) }
      loadAdminUsers()
    }))
  } catch (err) {
    box.textContent = err.message
  }
}

$('logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/auth/logout', { method: 'POST' }) } catch {}
  window.location.href = '/login.html'
})

async function boot() {
  loadUser()
  try {
    state.config = await api('/api/config')
  } catch (err) {
    showConfigError(`Cannot reach the API. Start the server with npm start. (${err.message})`)
    return
  }
  if (state.config.configError) showConfigError(state.config.configError)
  renderMode()
  renderAccounts()
  refreshLog()
  loadIndexMeta()
  refreshPositions()
  startPositionsAutoRefresh()
}

function renderMode() {
  const config = state.config
  const badge = $('modeBadge')
  badge.textContent = config.mode.toUpperCase()
  badge.className = `badge ${config.mode}`
  $('baseUrl').textContent = config.baseUrl

  const liveCount = config.accounts.filter(account => account.env === 'live').length
  const notes = []
  if (liveCount > 0) {
    notes.push(`${liveCount} LIVE account(s) · ${config.livePlacementAllowed ? 'real orders ENABLED' : 'placement blocked (ALLOW_LIVE=false)'}`)
  } else {
    notes.push('sandbox — no real orders')
  }
  if (config.dryRun) notes.push('DRY_RUN on')
  notes.push(`${config.accounts.length} account(s)`)
  if (config.staggerMs > 0) notes.push(`stagger ${config.staggerMs} ms`)
  $('modeNote').textContent = notes.join(' · ')

  $('placeHint').textContent = liveCount > 0
    ? (config.livePlacementAllowed
      ? 'LIVE accounts selected send real money orders. Double-check quantity and price.'
      : 'You have LIVE accounts, but placement is blocked until the server is restarted with ALLOW_LIVE=true.')
    : 'All accounts are sandbox — orders never reach the real market.'
}

async function reloadConfig() {
  state.config = await api('/api/config')
  if (state.config.configError) showConfigError(state.config.configError)
  else $('configError').hidden = true
  renderMode()
  renderAccounts()
}

function renderAccounts() {
  const wrap = $('accounts')
  wrap.innerHTML = ''

  if (!state.config.accounts.length) {
    wrap.innerHTML = '<p class="muted">No accounts yet. Add one below with your client ID and access token.</p>'
    updateSelectionHint()
    return
  }

  state.config.accounts.forEach(account => {
    const row = document.createElement('div')
    row.className = 'account'
    row.innerHTML = `
      <input type="checkbox" ${state.selected.has(account.label) ? 'checked' : ''} />
      <span class="account-name">${esc(account.label)}</span>
      <span class="badge ${esc(account.env)}">${esc(String(account.env || '').toUpperCase())}</span>
      <span class="muted small mono">${esc(account.clientIdMasked)}</span>
      <span class="pill">qty ×${esc(account.quantityMultiplier)}</span>
      <span class="status" data-status="${esc(account.label)}"></span>
      <button type="button" class="ghost small-btn remove-btn">Remove</button>`

    row.querySelector('input').addEventListener('change', event => {
      if (event.target.checked) state.selected.add(account.label)
      else state.selected.delete(account.label)
      updateSelectionHint()
    })

    row.querySelector('.remove-btn').addEventListener('click', async () => {
      if (!(await askConfirm({ title: 'Remove account?', text: `Remove account "${account.label}"? Its stored token will be deleted.`, okLabel: 'Remove account' }))) return
      try {
        await api(`/api/accounts/${encodeURIComponent(account.label)}`, { method: 'DELETE' })
        state.selected.delete(account.label)
        await reloadConfig()
        setFormStatus(`Removed "${account.label}".`, 'good')
      } catch (err) {
        setFormStatus(err.message, 'bad')
      }
    })

    wrap.appendChild(row)
  })

  updateSelectionHint()
}

function updateSelectionHint() {
  const total = state.config?.accounts.length || 0
  $('selectionHint').textContent = `${state.selected.size} of ${total} account(s) selected`
}

function selectAll(on) {
  state.selected = on ? new Set(state.config.accounts.map(a => a.label)) : new Set()
  renderAccounts()
}

function credentialToken() {
  return $('acctToken').value.trim()
}

function clearCredentialFields() {
  $('acctToken').value = ''
}

async function saveAccount() {
  const token = credentialToken()
  const payload = {
    label: $('acctLabel').value.trim(),
    clientId: $('acctClientId').value.trim(),
    accessToken: token,
    quantityMultiplier: Number($('acctMultiplier').value) || 1,
  }
  if (!payload.label) return setFormStatus('Enter a label (e.g. "me" or "friend").', 'bad')
  if (!/^\d+$/.test(payload.clientId)) return setFormStatus('Client ID must be numeric.', 'bad')

  const existing = state.config.accounts.find(a => a.label === payload.label)
  if (!payload.accessToken && !existing) return setFormStatus('Paste the Dhan access token for a new account.', 'bad')
  if (state.lastEnv) payload.env = state.lastEnv

  const button = $('saveAccount')
  button.disabled = true
  try {
    await api('/api/accounts', { method: 'POST', body: JSON.stringify(payload) })
    clearCredentialFields()
    state.selected.add(payload.label)
    await reloadConfig()
    setFormStatus(`Saved "${payload.label}".`, 'good')
  } catch (err) {
    setFormStatus(err.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function checkConnection() {
  const payload = {
    label: $('acctLabel').value.trim(),
    clientId: $('acctClientId').value.trim(),
    accessToken: credentialToken(),
  }
  const button = $('checkConnection')
  button.disabled = true
  setFormStatus('Checking connection…', '')
  try {
    const out = await api('/api/accounts/connect', { method: 'POST', body: JSON.stringify(payload) })
    if (!out.ok) {
      state.lastEnv = null
      throw new Error(out.errors.join(' · '))
    }

    state.lastEnv = out.env
    const name = out.profile?.name || out.profile?.clientId || 'connected'
    const balance = out.funds?.available != null ? money(out.funds.available) : 'balance —'
    const ip = out.ip?.ordersAllowed === true
      ? 'IP ok'
      : out.ip?.ordersAllowed === false
        ? 'IP blocked'
        : (out.env === 'live' ? 'IP not verifiable here — check IP Setup in Dhan Web' : 'IP not whitelisted')
    const expiry = out.tokenExpiry
      ? new Date(out.tokenExpiry).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
      : 'unknown'
    let note = `${out.env.toUpperCase()} · ${name} · ${balance} · ${ip} · token till ${expiry}`
    if (out.ip?.detectedIP) note += ` · detected IP: ${out.ip.detectedIP}`
    if (out.env === 'live' && !state.config.livePlacementAllowed) {
      note += ' — real orders stay blocked until ALLOW_LIVE=true'
    }
    setFormStatus(note, out.env === 'live' ? 'warn' : 'good')
  } catch (err) {
    state.lastEnv = null
    setFormStatus(err.message, 'bad')
  } finally {
    button.disabled = false
  }
}

async function checkAccounts() {
  const button = $('checkAccounts')
  button.disabled = true
  button.textContent = 'Checking…'
  try {
    const labels = state.selected.size ? [...state.selected] : state.config.accounts.map(a => a.label)
    const out = await api('/api/accounts/check', {
      method: 'POST',
      body: JSON.stringify({ accounts: labels }),
    })

    out.results.forEach(result => {
      const el = document.querySelector(`[data-status="${CSS.escape(result.label)}"]`)
      if (!el) return
      if (!result.ok) {
        el.textContent = result.errors.join(' | ')
        el.className = 'status bad'
        return
      }
      const balance = result.funds?.available != null ? money(result.funds.available) : 'balance —'
      const ip = result.ip?.ordersAllowed === true
        ? 'IP ok'
        : result.ip?.ordersAllowed === false
          ? 'IP blocked'
          : 'IP unknown'
      el.textContent = `${balance} · ${ip}`
      el.className = `status ${result.ip?.ordersAllowed === false ? 'warn' : 'good'}`
    })
  } catch (err) {
    showMessage(err.message)
  } finally {
    button.disabled = false
    button.textContent = 'Check selected'
  }
}

async function setIp() {
  const button = $('setIpBtn')
  const label = state.selected.size === 1 ? [...state.selected][0] : null
  if (!label) {
    showMessage('Select exactly one account to set IP')
    return
  }
  const ip = prompt('Enter IP to whitelist (leave blank for current IP):', '')
  if (ip === null) return // user cancelled
  button.disabled = true
  button.textContent = 'Setting IP…'
  try {
    const out = await api('/api/accounts/set-ip', {
      method: 'POST',
      body: JSON.stringify({ label, ip: ip.trim() }),
    })
    showMessage('IP updated successfully')
  } catch (err) {
    // DH-905 is a known Dhan API issue - endpoint may not accept programmatic updates
    if (err.code === 'DH-905') {
      showMessage('Dhan API returned an error (DH-905). This endpoint may not support programmatic IP updates.\n\nPlease whitelist your IP manually:\n1. Log into Dhan Web → Profile → Access DhanHQ APIs → IP Setup\n2. Add your IP there\n3. Regenerate your access token after adding the IP')
    } else {
      showMessage(err.message)
    }
  } finally {
    button.disabled = false
    button.textContent = 'Set IP'
  }
}

function currentUnderlying() {
  return state.indexMeta.find(u => u.name === state.underlying) || null
}

async function loadIndexMeta() {
  const wrap = $('underlyingTabs')
  try {
    const out = await api('/api/instruments/index-meta')
    state.indexMeta = out.underlyings || []
  } catch (err) {
    $('chainWrap').innerHTML = `<p class="muted small">Could not load instruments: ${esc(err.message)}</p>`
    state.indexMeta = state.indexMeta || []
  }

  // Keep static buttons (including Stocks). Bind all.
  wrap.querySelectorAll('button[data-underlying]').forEach(button => {
    button.addEventListener('click', () => {
      state.underlying = button.dataset.underlying
      wrap.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.underlying === state.underlying))
      applyUnderlyingMode()
    })
  })

  bindStockUi()
  applyUnderlyingMode()
}

function applyUnderlyingMode() {
  const isStocks = state.underlying === 'STOCKS'
  $('stockBrowser').hidden = !isStocks
  $('indexControls').hidden = isStocks
  $('quoteStatus').parentElement.hidden = isStocks
  $('chainWrap').hidden = isStocks
  if (isStocks) {
    stopQuotePolling()
    $('selectedInstrument').textContent = $('selectedInstrument').textContent.includes('Selected:') ? $('selectedInstrument').textContent : 'Select a stock to fill the order ticket, or click Chart.'
    renderStockList()
    return
  }
  hideStockChartIfEmptySelection()
  renderExpiries()
  refreshChain()
}

function hideStockChartIfEmptySelection() {
  // keep chart visible if user opened it; no-op
}

function bindStockUi() {
  if (state._stockUiBound) return
  state._stockUiBound = true
  const tabs = $('stockCapTabs')
  if (tabs) {
    tabs.querySelectorAll('button[data-cap]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.stockCap = btn.dataset.cap
        tabs.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.cap === state.stockCap))
        renderStockList()
      })
    })
  }
  const search = $('stockSearch')
  if (search) search.addEventListener('input', renderStockList)
  const close = $('closeChartBtn')
  if (close) close.addEventListener('click', hideStockChart)

  const intervalWrap = $('chartIntervals')
  if (intervalWrap) {
    intervalWrap.querySelectorAll('button[data-interval]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.chartInterval = btn.dataset.interval
        intervalWrap.querySelectorAll('button').forEach(b => b.classList.toggle('active', b.dataset.interval === state.chartInterval))
        state.chartOffset = 0
        if (state.chart) loadChart()
      })
    })
  }
  const left = $('chartScrollLeft')
  if (left) left.addEventListener('click', () => scrollChart(1))   // older candles
  const right = $('chartScrollRight')
  if (right) right.addEventListener('click', () => scrollChart(-1)) // newer candles
  const latest = $('chartLatestBtn')
  if (latest) latest.addEventListener('click', () => {
    const frame = $('chartFrame')
    if (frame) frame.scrollLeft = frame.scrollWidth - frame.clientWidth
  })

  const refresh = $('chartRefreshBtn')
  if (refresh) refresh.addEventListener('click', () => { if (state.chart) loadChart() })

  const zoomOut = $('chartZoomOut')
  if (zoomOut) zoomOut.addEventListener('click', () => zoomChart(-0.3))
  const zoomIn = $('chartZoomIn')
  if (zoomIn) zoomIn.addEventListener('click', () => zoomChart(+0.3))

  const buyBtn = $('chartBuyBtn')
  if (buyBtn) buyBtn.addEventListener('click', () => toggleChartArm('BUY'))
  const sellBtn = $('chartSellBtn')
  if (sellBtn) sellBtn.addEventListener('click', () => toggleChartArm('SELL'))
  const ordersBtn = $('chartOrdersBtn')
  if (ordersBtn) ordersBtn.addEventListener('click', loadAndDrawChartOrders)

  // Index chart buttons (SENSEX / NIFTY / CRUDE)
  document.querySelectorAll('.index-chart-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.chartArm = null
      updateChartArmUI()
      showIndexChart(btn.dataset.index)
    })
  })

  bindChartEvents()
  window.addEventListener('resize', () => { if (state.chart && !$('chartWrap').hidden) drawCandles(state._lastCandles || []) })
}

function renderExpiries() {
  const underlying = currentUnderlying()
  const select = $('expirySelect')
  select.innerHTML = ''
  if (!underlying) return

  const cutoff = Date.now() - 24 * 60 * 60 * 1000
  const upcoming = underlying.expiries.filter(e => new Date(String(e.value).replace(' ', 'T')).getTime() >= cutoff)
  const list = (upcoming.length ? upcoming : underlying.expiries).slice(0, 12)

  list.forEach(expiry => {
    const option = document.createElement('option')
    option.value = expiry.value
    option.textContent = `${expiry.label} · ${expiry.options} contracts`
    select.appendChild(option)
  })
}

function resetQuotes() {
  stopQuotePolling()
  state.quotes = {}
  state.quoteIds = []
  state.quoteAt = null
  if (!state.quotePlanMissing) state.quoteError = null
  renderQuoteStatus()
}

function refreshChain() {
  resetQuotes()
  if ($('indexType').value === 'FUTURES') {
    renderFutures()
    return
  }
  loadChain()
}

async function loadSpot() {
  // For NIFTY/SENSEX use index spot; for CRUDE use nearest futures price
  if (state.underlying === 'CRUDE') {
    return loadCrudeSpot()
  }
  const sec = INDEX_SECURITY[state.underlying]
  if (!sec) return null
  try {
    const out = await api('/api/quotes', { method: 'POST', body: JSON.stringify({ segment: 'IDX_I', securityIds: [sec] }) })
    const q = out.quotes?.[sec]
    if (q?.ltp) {
      state.spot[state.underlying] = q.ltp
      $('spotLabel').textContent = `${state.underlying} spot ${q.ltp.toFixed(2)}`
    }
    return q?.ltp || null
  } catch {
    $('spotLabel').textContent = $('spotLabel').textContent || `${state.underlying} spot unavailable`
    return null
  }
}

async function loadCrudeSpot() {
  // Get nearest futures contract as spot proxy for CRUDE
  try {
    const meta = state.indexMeta.find(u => u.name === 'CRUDE')
    if (!meta?.futures?.length) return null
    // Use first (nearest) futures contract
    const nearestFut = meta.futures[0]
    const out = await api('/api/quotes', { method: 'POST', body: JSON.stringify({ segment: 'MCX_COMM', securityIds: [nearestFut.securityId] }) })
    const q = out.quotes?.[nearestFut.securityId]
    if (q?.ltp) {
      state.spot['CRUDE'] = q.ltp
      $('spotLabel').textContent = `CRUDE spot ~${q.ltp.toFixed(2)} (nearest fut)`
    }
    return q?.ltp || null
  } catch {
    $('spotLabel').textContent = 'CRUDE spot unavailable'
    return null
  }
}

async function loadChain() {
  const expiry = $('expirySelect').value
  const wrap = $('chainWrap')
  if (!expiry) {
    wrap.innerHTML = '<p class="muted small">No expiries available.</p>'
    return
  }

  wrap.innerHTML = '<p class="muted small">Loading chain…</p>'
  try {
    const [out] = await Promise.all([
      api(`/api/instruments/index-chain?underlying=${encodeURIComponent(state.underlying)}&expiry=${encodeURIComponent(expiry)}`),
      loadSpot(),
    ])
    state.chain = out
    renderOptions(out)
  } catch (err) {
    wrap.innerHTML = `<p class="muted small">Could not load chain: ${esc(err.message)}</p>`
  }
}

function legPick(leg, strike, type) {
  return {
    securityId: leg.securityId,
    segment: currentUnderlying()?.exchangeSegment,
    label: `${state.underlying} ${strike} ${type}`,
    lotSize: leg.lotSize,
  }
}

function actionCell(leg, strike, type) {
  if (!leg) return '<td class="leg-actions"></td>'
  const attr = esc(JSON.stringify(legPick(leg, strike, type)))
  return `<td class="leg-actions">
      <button type="button" class="bs buy" data-side="BUY" data-pick="${attr}" title="Buy ${esc(state.underlying)} ${strike} ${type}">B</button>
      <button type="button" class="bs sell" data-side="SELL" data-pick="${attr}" title="Sell ${esc(state.underlying)} ${strike} ${type}">S</button>
      <button type="button" class="ghost small-btn chart-leg" data-security="${leg.securityId}" data-segment="${legPick(leg, strike, type).segment}" data-label="${esc(`${state.underlying} ${strike} ${type}`)}" title="Chart ${esc(state.underlying)} ${strike} ${type}">Chart</button>
    </td>`
}

function priceCell(leg) {
  if (!leg) return '<td class="leg-price muted">—</td>'
  return `<td class="leg-price" data-quote="${esc(leg.securityId)}">
      <span class="ltp">—</span>
      <span class="chg"></span>
    </td>`
}

const INDEX_SECURITY = { NIFTY: '13', SENSEX: '51', CRUDE: '16830' }

const STOCK_LISTS = {
  LARGECAP: [
    { symbol:'RELIANCE', name:'Reliance Industries', tv:'NSE:RELIANCE' },
    { symbol:'TCS', name:'Tata Consultancy Services', tv:'NSE:TCS' },
    { symbol:'HDFCBANK', name:'HDFC Bank', tv:'NSE:HDFCBANK' },
    { symbol:'ICICIBANK', name:'ICICI Bank', tv:'NSE:ICICIBANK' },
    { symbol:'INFY', name:'Infosys', tv:'NSE:INFY' },
    { symbol:'BHARTIARTL', name:'Bharti Airtel', tv:'NSE:BHARTIARTL' },
    { symbol:'ITC', name:'ITC', tv:'NSE:ITC' },
    { symbol:'SBIN', name:'State Bank of India', tv:'NSE:SBIN' },
    { symbol:'LT', name:'Larsen & Toubro', tv:'NSE:LT' },
    { symbol:'HINDUNILVR', name:'Hindustan Unilever', tv:'NSE:HINDUNILVR' },
    { symbol:'AXISBANK', name:'Axis Bank', tv:'NSE:AXISBANK' },
    { symbol:'KOTAKBANK', name:'Kotak Mahindra Bank', tv:'NSE:KOTAKBANK' },
    { symbol:'BAJFINANCE', name:'Bajaj Finance', tv:'NSE:BAJFINANCE' },
    { symbol:'MARUTI', name:'Maruti Suzuki', tv:'NSE:MARUTI' },
    { symbol:'SUNPHARMA', name:'Sun Pharma', tv:'NSE:SUNPHARMA' },
    { symbol:'TITAN', name:'Titan Company', tv:'NSE:TITAN' },
  ],
  MIDCAP: [
    { symbol:'FEDERALBNK', name:'Federal Bank', tv:'NSE:FEDERALBNK' },
    { symbol:'IDFCFIRSTB', name:'IDFC First Bank', tv:'NSE:IDFCFIRSTB' },
    { symbol:'AUBANK', name:'AU Small Finance Bank', tv:'NSE:AUBANK' },
    { symbol:'PERSISTENT', name:'Persistent Systems', tv:'NSE:PERSISTENT' },
    { symbol:'COFORGE', name:'Coforge', tv:'NSE:COFORGE' },
    { symbol:'MPHASIS', name:'Mphasis', tv:'NSE:MPHASIS' },
    { symbol:'DIXON', name:'Dixon Technologies', tv:'NSE:DIXON' },
    { symbol:'POLYCAB', name:'Polycab India', tv:'NSE:POLYCAB' },
    { symbol:'VOLTAS', name:'Voltas', tv:'NSE:VOLTAS' },
    { symbol:'ASHOKLEY', name:'Ashok Leyland', tv:'NSE:ASHOKLEY' },
    { symbol:'BHARATFORG', name:'Bharat Forge', tv:'NSE:BHARATFORG' },
    { symbol:'MAXHEALTH', name:'Max Healthcare', tv:'NSE:MAXHEALTH' },
    { symbol:'ASTRAL', name:'Astral', tv:'NSE:ASTRAL' },
    { symbol:'CUMMINSIND', name:'Cummins India', tv:'NSE:CUMMINSIND' },
    { symbol:'GODREJPROP', name:'Godrej Properties', tv:'NSE:GODREJPROP' },
    { symbol:'INDHOTEL', name:'Indian Hotels', tv:'NSE:INDHOTEL' },
    { symbol:'JUBLFOOD', name:'Jubilant FoodWorks', tv:'NSE:JUBLFOOD' },
    { symbol:'MUTHOOTFIN', name:'Muthoot Finance', tv:'NSE:MUTHOOTFIN' },
    { symbol:'PAGEIND', name:'Page Industries', tv:'NSE:PAGEIND' },
    { symbol:'SUPREMEIND', name:'Supreme Industries', tv:'NSE:SUPREMEIND' },
    { symbol:'TATACOMM', name:'Tata Communications', tv:'NSE:TATACOMM' },
    { symbol:'TIINDIA', name:'Tube Investments', tv:'NSE:TIINDIA' },
    { symbol:'UPL', name:'UPL', tv:'NSE:UPL' },
    { symbol:'ABCAPITAL', name:'Aditya Birla Capital', tv:'NSE:ABCAPITAL' },
  ],
  SMALLCAP: [
    { symbol:'LAURUSLABS', name:'Laurus Labs', tv:'NSE:LAURUSLABS' },
    { symbol:'GRANULES', name:'Granules India', tv:'NSE:GRANULES' },
    { symbol:'PVRINOX', name:'PVR INOX', tv:'NSE:PVRINOX' },
    { symbol:'KEC', name:'KEC International', tv:'NSE:KEC' },
    { symbol:'CENTURYPLY', name:'Century Plyboards', tv:'NSE:CENTURYPLY' },
    { symbol:'DEEPAKNTR', name:'Deepak Nitrite', tv:'NSE:DEEPAKNTR' },
    { symbol:'ZENSARTECH', name:'Zensar Technologies', tv:'NSE:ZENSARTECH' },
    { symbol:'RADICO', name:'Radico Khaitan', tv:'NSE:RADICO' },
    { symbol:'TANLA', name:'Tanla Platforms', tv:'NSE:TANLA' },
    { symbol:'HAPPSTMNDS', name:'Happiest Minds', tv:'NSE:HAPPSTMNDS' },
    { symbol:'IDFC', name:'IDFC Ltd', tv:'NSE:IDFC' },
    { symbol:'BSE', name:'BSE Ltd', tv:'NSE:BSE' },
    { symbol:'CDSL', name:'CDSL', tv:'NSE:CDSL' },
    { symbol:'ANGELONE', name:'Angel One', tv:'NSE:ANGELONE' },
    { symbol:'IEX', name:'Indian Energy Exchange', tv:'NSE:IEX' },
    { symbol:'NBCC', name:'NBCC India', tv:'NSE:NBCC' },
    { symbol:'HUDCO', name:'HUDCO', tv:'NSE:HUDCO' },
    { symbol:'MANAPPURAM', name:'Manappuram Finance', tv:'NSE:MANAPPURAM' },
    { symbol:'RBLBANK', name:'RBL Bank', tv:'NSE:RBLBANK' },
    { symbol:'IRCON', name:'IRCON International', tv:'NSE:IRCON' },
    { symbol:'PNBHOUSING', name:'PNB Housing Finance', tv:'NSE:PNBHOUSING' },
    { symbol:'GPIL', name:'Godawari Power & Ispat', tv:'NSE:GPIL' },
    { symbol:'EQUITASBNK', name:'Equitas Small Finance Bank', tv:'NSE:EQUITASBNK' },
    { symbol:'JWL', name:'Jupiter Wagons', tv:'NSE:JWL' },
  ],
}
state.stockCap = 'LARGECAP'

function renderStockList() {
  const box = $('stockList')
  if (!box) return
  const q = String($('stockSearch')?.value || '').trim().toUpperCase()
  const list = (STOCK_LISTS[state.stockCap] || []).filter(s => !q || s.symbol.includes(q) || s.name.toUpperCase().includes(q))
  if (!list.length) { box.innerHTML = '<p class="muted small">No stocks match.</p>'; return }
  box.innerHTML = list.map(s => `
    <div class="stock-row">
      <button type="button" class="stock-pick" data-symbol="${esc(s.symbol)}" data-tv="${esc(s.tv)}" data-name="${esc(s.name)}">
        <span class="stock-symbol">${esc(s.symbol)}</span>
        <span class="muted small">${esc(s.name)}</span>
      </button>
      <div class="row-actions">
        <button type="button" class="ghost small-btn stock-chart" data-symbol="${esc(s.symbol)}" data-tv="${esc(s.tv)}" data-name="${esc(s.name)}">Chart</button>
      </div>
    </div>`).join('')
  box.querySelectorAll('.stock-pick').forEach(btn => btn.addEventListener('click', () => selectStock(btn.dataset, false)))
  box.querySelectorAll('.stock-chart').forEach(btn => btn.addEventListener('click', (e) => { e.stopPropagation(); selectStock(btn.dataset, true) }))
}

async function selectStock(meta, chartOnly) {
  const symbol = meta.symbol
  const name = meta.name || symbol
  $('selectedInstrument').textContent = `Selected: ${symbol} · ${name} (resolving on Dhan...)`
  try {
    const out = await api(`/api/instruments/search?q=${encodeURIComponent(symbol)}&exchange=NSE&limit=20`)
    const match = (out.results || []).find(r => r.symbol === symbol && r.segment === 'E' && r.exchange === 'NSE') || (out.results || []).find(r => r.segment === 'E')
    if (!match) throw new Error(`Could not resolve ${symbol} on Dhan. Try manual search.`)

    if (!chartOnly) {
      $('securityId').value = match.securityId
      $('exchangeSegment').value = match.exchangeSegment || 'NSE_EQ'
      $('productType').value = 'CNC'
      state.currentLotSize = 1
      $('lots').value = 1
      updateLotHint(1)
      $('selectedInstrument').textContent = `Selected: ${match.symbol} · ${match.name || name} (${match.exchangeSegment}) · Security ${match.securityId}`
    } else {
      $('selectedInstrument').textContent = `Chart: ${match.symbol} · ${match.name || name} (Security ${match.securityId})`
    }

    await showStockChart({
      securityId: String(match.securityId),
      exchangeSegment: match.exchangeSegment || 'NSE_EQ',
      instrument: 'EQUITY',
      symbol: match.symbol,
      name: match.name || name,
    })
  } catch (err) {
    $('selectedInstrument').textContent = `${chartOnly ? 'Chart' : 'Selection'} failed for ${symbol}: ${err.message}`
    showChartError(err.message)
  }
}

function showChartError(message) {
  const wrap = $('chartWrap')
  if (wrap) wrap.hidden = false
  const status = $('chartStatus')
  if (status) { status.textContent = message; status.className = 'hint bad'; }
  const empty = $('chartEmpty')
  if (empty) { empty.hidden = false; empty.textContent = message; }
  drawCandles([])
}

state.chartInterval = state.chartInterval || '15'
state.chartOffset = state.chartOffset || 0

function chartIntervalLabel(v) {
  return ({'1':'1 min','2':'2 min','3':'3 min','15':'15 min','30':'30 min','60':'1 hour','1D':'1 day','1W':'1 week','1M':'1 month'})[v] || v
}

function visibleCandleCount(width) {
  return Math.max(30, Math.min(160, Math.floor((width - 80) / 10)))
}

async function showIndexChart(underlying) {
  const sec = INDEX_SECURITY[underlying]
  if (!sec) { showMessage(`No security ID for ${underlying}`); return }
  const target = {
    securityId: String(sec),
    exchangeSegment: 'IDX_I',
    instrument: 'INDEX',
    symbol: underlying,
    name: underlying,
  }
  state.chart = target
  state.chartOffset = 0
  const wrap = $('chartWrap')
  if (wrap) wrap.hidden = false
  $('chartTitle').textContent = `${underlying} · Index (Dhan data)`
  $('chartStatus').textContent = 'Loading index chart from Dhan...'
  $('chartStatus').className = 'hint'
  $('chartEmpty').hidden = true
  await loadChart()
}

function instrumentTypeFor(underlying) {
  const u = String(underlying || '').toUpperCase()
  if (u === 'CRUDE') return 'OPTFUT'
  if (u === 'NIFTY' || u === 'SENSEX') return 'OPTIDX'
  return 'OPTIDX'
}

async function showOptionChart(securityId, segment, label) {
  const target = {
    securityId: String(securityId),
    exchangeSegment: segment || currentUnderlying()?.exchangeSegment || 'BSE_FNO',
    instrument: instrumentTypeFor(state.underlying || 'SENSEX'),
    symbol: label,
    name: label,
  }
  state.chart = target
  state.chartOffset = 0
  const wrap = $('chartWrap')
  if (wrap) wrap.hidden = false
  $('chartTitle').textContent = `${label} · Option (Dhan data)`
  $('chartStatus').textContent = 'Loading option chart from Dhan...'
  $('chartStatus').className = 'hint'
  $('chartEmpty').hidden = true
  await loadChart()
}

async function showStockChart(target) {
  state.chart = target
  state.chartOffset = 0
  const wrap = $('chartWrap')
  if (wrap) wrap.hidden = false
  $('chartTitle').textContent = `${target.symbol} · ${target.name || ''} (Dhan data)`
  $('chartStatus').textContent = 'Loading chart from Dhan...'
  $('chartStatus').className = 'hint'
  $('chartEmpty').hidden = true
  await loadChart()
}

async function loadChart() {
  const target = state.chart
  if (!target) return
  const interval = state.chartInterval || '15'
  $('chartStatus').textContent = `Loading ${chartIntervalLabel(interval)} candles from Dhan...`
  $('chartStatus').className = 'hint'
  try {
    const out = await api('/api/charts/candles', {
      method: 'POST',
      body: JSON.stringify({
        securityId: target.securityId,
        exchangeSegment: target.exchangeSegment,
        instrument: target.instrument || 'EQUITY',
        interval,
      }),
    })
    const candles = out.candles || []
    if (!candles.length) {
      state._lastCandles = []
      showChartError('No candle data returned from Dhan for this interval.')
      return
    }
    state._lastCandles = candles
    state.chartOffset = Math.min(state.chartOffset || 0, Math.max(0, candles.length - 1))
    drawCandles(candles)
    const last = candles[candles.length - 1]
    $('chartStatus').textContent = `Showing ${chartIntervalLabel(interval)} candles from Dhan (${out.account || 'account'}). Latest close: ${Number(last.c).toFixed(2)}`
    $('chartStatus').className = 'hint ok'
    $('chartEmpty').hidden = true
  } catch (err) {
    state._lastCandles = []
    showChartError(err.message || 'Failed to load chart')
  }
}

function scrollChart(direction) {
  const frame = $('chartFrame')
  if (!frame) return
  const scrollStep = frame.clientWidth * 0.5
  frame.scrollBy({ left: direction * scrollStep, behavior: 'smooth' })
}

function zoomChart(delta) {
  const next = Math.max(0.4, Math.min(2.5, (state.chartZoom || 1) + delta))
  if (next === (state.chartZoom || 1)) return
  state.chartZoom = next
  const candles = state._lastCandles || []
  if (candles.length) drawCandles(candles)
}

function drawCandles(candles) {
  const canvas = $('chartCanvas')
  const empty = $('chartEmpty')
  const frame = $('chartFrame')
  if (!canvas || !frame) return
  const dpr = window.devicePixelRatio || 1
  const zoom = Math.max(0.4, Math.min(2.5, state.chartZoom || 1))
  const containerW = Math.max(320, frame.clientWidth - 2)
  const containerH = Math.max(280, frame.clientHeight - 2)

  if (!candles.length) {
    if (empty) empty.hidden = false
    canvas.style.width = containerW + 'px'
    canvas.style.height = containerH + 'px'
    canvas.width = Math.floor(containerW * dpr)
    canvas.height = Math.floor(containerH * dpr)
    const ctx = canvas.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, containerW, containerH)
    return
  }
  if (empty) empty.hidden = true

  // All candles drawn; canvas grows wider than container → native scrollbars appear
  const n = candles.length
  const baseStep = 10
  const step = baseStep * zoom
  const canvasW = Math.max(containerW, n * step + 60)
  const canvasH = containerH
  canvas.style.width = canvasW + 'px'
  canvas.style.height = canvasH + 'px'
  canvas.width = Math.floor(canvasW * dpr)
  canvas.height = Math.floor(canvasH * dpr)
  const ctx = canvas.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, canvasW, canvasH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, canvasW, canvasH)

  const pad = { left: 10, right: 58, top: 14, bottom: 24 }
  const plotW = canvasW - pad.left - pad.right
  const plotH = canvasH - pad.top - pad.bottom
  const highs = candles.map(c => c.h)
  const lows = candles.map(c => c.l)
  let min = Math.min(...lows)
  let max = Math.max(...highs)
  if (!Number.isFinite(min) || !Number.isFinite(max) || min === max) { min -= 1; max += 1; }
  const range = (max - min) || 1
  min -= range * 0.05
  max += range * 0.05
  const yFor = (price) => pad.top + (max - price) * (plotH / (max - min || 1))
  const bodyW = Math.max(2, Math.min(10, step * 0.55))

  // grid + price labels (right side)
  ctx.strokeStyle = '#1f2a44'
  ctx.lineWidth = 1
  ctx.fillStyle = '#9fb0d0'
  ctx.font = '11px sans-serif'
  for (let i = 0; i <= 4; i++) {
    const price = min + (max - min) * (i / 4)
    const y = yFor(price)
    ctx.beginPath(); ctx.moveTo(pad.left, y); ctx.lineTo(canvasW - pad.right, y); ctx.stroke()
    ctx.fillText(price.toFixed(2), canvasW - pad.right + 4, y + 4)
  }

  candles.forEach((c, i) => {
    const x = pad.left + i * step + step / 2
    const up = c.c >= c.o
    const color = up ? '#2dd4bf' : '#fb7185'
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.beginPath()
    ctx.moveTo(x, yFor(c.h))
    ctx.lineTo(x, yFor(c.l))
    ctx.stroke()
    const yOpen = yFor(c.o)
    const yClose = yFor(c.c)
    const top = Math.min(yOpen, yClose)
    const bh = Math.max(1, Math.abs(yClose - yOpen))
    ctx.fillRect(x - bodyW / 2, top, bodyW, bh)
  })

  // x labels
  ctx.fillStyle = '#9fb0d0'
  const labelEvery = Math.max(1, Math.floor(n / 6))
  const isIntraday = ['1','2','3','15','30','60'].includes(state.chartInterval)
  for (let i = 0; i < n; i += labelEvery) {
    const x = pad.left + i * step + step / 2
    const d = new Date(candles[i].t * 1000)
    const label = isNaN(d.getTime()) ? '' : (isIntraday
      ? d.toLocaleString('en-IN', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' })
      : d.toLocaleDateString('en-IN', { day:'2-digit', month:'short', year:'2-digit' }))
    ctx.fillText(label, Math.max(pad.left, x - 24), canvasH - 6)
  }

  // range hint
  const a = candles[0], b = candles[candles.length - 1]
  const fmt = (ts) => {
    const d = new Date(ts * 1000); if (isNaN(d.getTime())) return '';
    return isIntraday ? d.toLocaleString('en-IN',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : d.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})
  }
  const status = $('chartStatus')
  if (status && status.className.includes('ok')) {
    status.textContent = `${chartIntervalLabel(state.chartInterval)} · ${fmt(a.t)} → ${fmt(b.t)} · ${candles.length} candles · zoom ${Math.round(zoom * 100)}% · Latest close: ${Number(b.c).toFixed(2)}`
  }

  // geometry for price<->pixel and order lines (uses full canvas width so lines stay aligned on scroll)
  const allHighs = candles.map(c => c.h)
  const allLows = candles.map(c => c.l)
  const fmin = Math.min(...allLows), fmax = Math.max(...allHighs)
  const frange = (fmax - fmin) || 1
  const fmin2 = fmin - frange * 0.05, fmax2 = fmax + frange * 0.05
  state.chartGeom = { pad, plotW, plotH, min: fmin2, max: fmax2, n, step, w: canvasW, h: canvasH }

  drawChartOrders()
}

/* ---------- on-chart trading ---------- */

function yForPrice(price) {
  const g = state.chartGeom
  if (!g) return null
  const y = g.pad.top + (g.max - price) * (g.plotH / (g.max - g.min || 1))
  return Math.max(g.pad.top, Math.min(g.pad.top + g.plotH, y))
}

function priceForY(y) {
  const g = state.chartGeom
  if (!g) return null
  return g.max - (y - g.pad.top) * (g.max - g.min) / (g.plotH || 1)
}

function orderLinePrice(o) {
  const t = String(o.orderType || '').toUpperCase()
  if (t === 'LIMIT') return Number(o.price || 0)
  return Number(o.triggerPrice || o.price || 0)
}

function lineColorFor(side) {
  return (side || '').toUpperCase() === 'BUY' ? '#22c55e' : '#ef4444'
}

function drawChartOrders() {
  const canvas = $('chartCanvas')
  const g = state.chartGeom
  if (!canvas || !g) return
  const ctx = canvas.getContext('2d')
  const dpr = window.devicePixelRatio || 1
  const w = g.w, h = g.h
  const pad = g.pad, plotW = g.plotW
  const x0 = pad.left, x1 = w - pad.right

  ctx.save()
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  for (const o of state.chartOrders || []) {
    const price = orderLinePrice(o)
    if (!(price > 0)) continue
    const y = yForPrice(price)
    if (y == null) continue
    const side = String(o.transactionType || '').toUpperCase()
    const color = lineColorFor(side)
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.setLineDash([6, 4])
    ctx.beginPath()
    ctx.moveTo(x0, y)
    ctx.lineTo(x1, y)
    ctx.stroke()
    ctx.setLineDash([])
    const label = `${side} #${String(o.orderId).slice(-6)} ₹${price.toFixed(2)}`
    ctx.fillStyle = color
    ctx.font = '12px sans-serif'
    ctx.fillText(label, x1 + 6, y + 5)
    ctx.fillStyle = '#9fb0d0'
    ctx.font = '11px sans-serif'
    ctx.fillText(o.orderType, x1 + 6, y + 18)
  }
  ctx.restore()
}

function toggleChartArm(side) {
  if (state.chartArm === side) { state.chartArm = null; $('chartTradeHint').textContent = ''; updateChartArmUI(); return }
  state.chartArm = side
  const hint = $('chartTradeHint')
  if (hint) hint.textContent = `Chart armed: click chart to place ${side} LIMIT @ clicked price`
  updateChartArmUI()
}

function updateChartArmUI() {
  const buy = $('chartBuyBtn'), sell = $('chartSellBtn')
  if (buy) buy.classList.toggle('armed', state.chartArm === 'BUY')
  if (sell) sell.classList.toggle('armed', state.chartArm === 'SELL')
}

async function placeChartOrder(side) {
  const g = state.chartGeom
  if (!g || !state.chart) { showMessage('Chart not ready'); return }
  const price = priceForY(state.chartHoverY || 0)
  if (!(price > 0)) { showMessage('Click on the chart to set the price'); return }
  const securityId = state.chart.securityId
  const accounts = [...(state.selected || [])]
  if (!accounts.length) { showMessage('Select at least one account'); return }
  const segment = state.chart.exchangeSegment || 'NSE_EQ'
  const products = allowedProducts(segment)
  const product = products.includes('INTRADAY') ? 'INTRADAY' : (products[0] || 'CNC')
  const qty = Number($('chartQty').value) || 1
  const order = {
    transactionType: side,
    exchangeSegment: segment,
    productType: product,
    orderType: 'LIMIT',
    validity: 'DAY',
    securityId: String(securityId),
    quantity: qty,
    price: Math.round(price * 100) / 100,
    accounts,
  }
  const summary = `${side} ${qty} × ${securityId} @ ₹${order.price} (${segment} · ${product})`
  if (!(await askConfirm({ title: 'Place chart order?', text: summary + '\nMode: ' + (state.config && state.config.mode ? state.config.mode.toUpperCase() : 'LIVE'), okLabel: 'Place order' }))) return
  state.chartArm = null; updateChartArmUI(); $('chartTradeHint').textContent = ''
  try {
    const out = await api('/api/orders/place', { method: 'POST', body: JSON.stringify({ ...order, confirm: true }) })
    state.batch = out
    renderBatch(out)
    refreshLog()
    refreshPositions()
    loadAndDrawChartOrders()
    showMessage(`Chart ${side} order placed`)
  } catch (err) {
    showMessage(err.message, 'Chart order failed')
  }
}

async function loadAndDrawChartOrders() {
  if (!state.chart) return
  const accountsParam = [...(state.selected || [])].map(a => a.label).join(',')
  try {
    const out = await api(`/api/orders/open?securityId=${encodeURIComponent(state.chart.securityId)}&accounts=${encodeURIComponent(accountsParam)}`)
    state.chartOrders = out.orders || []
    if (out.errors && out.errors.length) $('chartTradeHint').textContent = out.errors.join(' ; ')
    drawChartOrders()
  } catch (err) {
    state.chartOrders = []
    drawChartOrders()
  }
}

function bindChartEvents() {
  const canvas = $('chartCanvas')
  if (!canvas) return
  let drag = null
  let clickStart = null
  let raf = null

  const canvasPos = () => {
    const rect = canvas.getBoundingClientRect()
    const dpr = window.devicePixelRatio || 1
    return { rect, dpr }
  }

  canvas.addEventListener('mousedown', ev => {
    if (!state.chartGeom) return
    const { rect, dpr } = canvasPos()
    const x = (ev.clientX - rect.left) * dpr
    const y = (ev.clientY - rect.top) * dpr

    // click on an existing order line -> open edit popup instantly (no drag delay)
    const hit = (state.chartOrders || []).find(o => {
      const p = orderLinePrice(o)
      if (!(p > 0)) return false
      const yy = yForPrice(p)
      return yy != null && Math.abs(yy - y) <= 8 && Math.abs(x - (canvas.width / dpr - 58)) > 40
    })
    if (hit) {
      // Open edit popup immediately on mousedown for snappy response
      openChartEdit(hit, y)
      drag = null
      clickStart = null
      return
    }

    // otherwise if armed -> place order at click price
    if (state.chartArm) {
      const p = priceForY(y)
      if (p > 0) { state.chartHoverY = y; placeChartOrder(state.chartArm) }
      return
    }

    // potential drag on empty chart area: start tracking
    drag = { x0: x, y0: y }
    clickStart = { x, y }
    canvas.style.cursor = 'ns-resize'
  }, { passive: false })

  window.addEventListener('mousemove', ev => {
    if (!drag) return
    if (raf) return // throttle via rAF
    raf = requestAnimationFrame(() => {
      raf = null
      const canvas = $('chartCanvas')
      if (!canvas) return
      const { rect, dpr } = canvasPos()
      const x = (ev.clientX - rect.left) * dpr
      const y = (ev.clientY - rect.top) * dpr
      state.chartHoverY = y

      // Only enter drag mode if moved beyond threshold
      if (!drag.moved && (Math.abs(x - drag.x0) > 8 || Math.abs(y - drag.y0) > 8)) {
        drag.moved = true
      }
      if (!drag.moved) return

      drawCandles(state._lastCandles || [])
      drawChartOrders()
      const ctx = canvas.getContext('2d')
      ctx.save(); ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      const p = priceForY(y)
      if (p > 0) {
        const yy = yForPrice(p)
        ctx.strokeStyle = '#fbbf24'; ctx.lineWidth = 2; ctx.setLineDash([4, 4])
        ctx.beginPath(); ctx.moveTo(10, yy); ctx.lineTo((canvas.width / dpr) - 58, yy); ctx.stroke()
        ctx.fillStyle = '#fbbf24'; ctx.font = '12px sans-serif'
        ctx.fillText(`₹${p.toFixed(2)}`, 12, yy - 6)
      }
      ctx.restore()
    })
  }, { passive: false })

  window.addEventListener('mouseup', async ev => {
    if (!drag) return
    const canvas = $('chartCanvas')
    if (!canvas) return
    const { rect, dpr } = canvasPos()
    const x = (ev.clientX - rect.left) * dpr
    const y = (ev.clientY - rect.top) * dpr
    const newPrice = priceForY(y)
    const moved = drag.moved || Math.abs(x - drag.x0) > 8 || Math.abs(y - drag.y0) > 8
    drag = null
    clickStart = null
    canvas.style.cursor = ''
    cancelAnimationFrame(raf); raf = null

    if (!(newPrice > 0)) return
    state.chartArm = null; updateChartArmUI(); $('chartTradeHint').textContent = ''

    // Click (no significant move) on empty area: place armed order
    if (!moved && state.chartArm) {
      const p = priceForY(y)
      if (p > 0) { state.chartHoverY = y; placeChartOrder(state.chartArm) }
      return
    }

    // Drag on empty chart area with no armed side -> nothing to do
    if (!moved) return

    // Drag modified a price: find closest order line near the start Y to modify
    const startPrice = priceForY(drag.y0)
    if (!(startPrice > 0)) return
    const order = (state.chartOrders || []).find(o => {
      const p = orderLinePrice(o)
      if (!(p > 0)) return false
      const yy = yForPrice(p)
      return yy != null && Math.abs(yy - drag.y0) <= 10
    })
    if (!order) return

    if (!(await askConfirm({ title: 'Modify order?', text: `Move #${String(order.orderId).slice(-6)} (${order.transactionType}) ₹${order.price.toFixed(2)} → ₹${newPrice.toFixed(2)}?`, okLabel: 'Modify' }))) return
    try {
      const out = await api('/api/orders/modify', { method: 'POST', body: JSON.stringify({ label: order.label, orderId: order.orderId, price: Math.round(newPrice * 100) / 100, quantity: order.quantity, confirm: true }) })
      if (out.ok) { loadAndDrawChartOrders(); refreshLog(); refreshPositions(); showMessage(`Order modified @ ₹${newPrice.toFixed(2)}`) }
      else showMessage(out.error || 'Modify failed')
    } catch (err) { showMessage(err.message, 'Modify failed') }
  })

  // Edit overlay handlers
  $('chartEditCancel')?.addEventListener('click', closeChartEdit)
  $('chartEditSave')?.addEventListener('click', async () => {
    const orderId = $('chartEditOrderId').textContent.trim()
    const price = Number($('chartEditPrice').value)
    const qty = Number($('chartEditQty').value)
    if (!(price > 0)) { $('chartEditError').textContent = 'Enter a valid price'; $('chartEditError').hidden = false; return }
    if (!Number.isInteger(qty) || qty < 1) { $('chartEditError').textContent = 'Enter a valid quantity'; $('chartEditError').hidden = false; return }
    const order = state.chartOrders.find(o => String(o.orderId) === orderId)
    if (!order) { closeChartEdit(); return }
    const btn = $('chartEditSave'); btn.disabled = true; btn.textContent = 'Modifying…'
    try {
      const out = await api('/api/orders/modify', { method: 'POST', body: JSON.stringify({ label: order.label, orderId, price: Math.round(price * 100) / 100, quantity: qty, confirm: true }) })
      if (out.ok) {
        closeChartEdit()
        loadAndDrawChartOrders()
        refreshLog()
        refreshPositions()
        showMessage(`Order modified @ ₹${price.toFixed(2)} · qty ${qty}`)
      } else {
        $('chartEditError').textContent = out.error || 'Modify failed'
        $('chartEditError').hidden = false
      }
    } catch (err) {
      $('chartEditError').textContent = err.message
      $('chartEditError').hidden = false
    } finally { btn.disabled = false; btn.textContent = 'Modify order' }
  })
  // close editor when clicking outside
  document.addEventListener('mousedown', ev => {
    if (!state.chartEdit) return
    const wrap = $('chartEditWrap')
    if (wrap && !wrap.hidden && !wrap.contains(ev.target)) closeChartEdit()
  })
}

function openChartEdit(order, y) {
  state.chartEdit = { orderId: order.orderId, y }
  const wrap = $('chartEditWrap')
  const card = wrap?.querySelector('.chart-edit-card')
  if (!wrap) return
  const title = $('chartEditOrderId'); if (title) title.textContent = String(order.orderId).slice(-6)
  const px = $('chartEditPrice'); if (px) { px.value = orderLinePrice(order); px.focus() }
  const qx = $('chartEditQty'); if (qx) qx.value = order.quantity
  const err = $('chartEditError'); if (err) { err.hidden = true; err.textContent = '' }
  wrap.hidden = false
  // position near the line vertically, clamped into view
  const g = state.chartGeom
  if (g && card) {
    const lineY = yForPrice(orderLinePrice(order))
    const top = lineY != null ? Math.max(10, Math.min(lineY - 90, g.h - card.offsetHeight - 10)) : 120
    card.style.position = 'absolute'
    card.style.left = '50%'
    card.style.transform = `translateX(-50%) translateY(${top}px)`
  }
}

function closeChartEdit() {
  state.chartEdit = null
  const wrap = $('chartEditWrap')
  if (wrap) wrap.hidden = true
  const card = wrap?.querySelector('.chart-edit-card')
  if (card) { card.style.position = ''; card.style.transform = ''; card.style.left = '' }
}

function hideStockChart() {
  const wrap = $('chartWrap')
  if (wrap) wrap.hidden = true
}

function pickAroundAtm(strikes, spot) {
  if (!strikes.length) return []
  const windowEachSide = 5 // 5 above + ATM + 4 below = 10 strikes = 20 options (10 CE + 10 PE)
  let atmIndex = 0
  if (Number.isFinite(spot) && spot > 0) {
    let best = Infinity
    strikes.forEach((s, i) => {
      const d = Math.abs(s.strike - spot)
      if (d < best) { best = d; atmIndex = i }
    })
  } else {
    atmIndex = Math.floor(strikes.length / 2)
  }
  const total = 10
  const start = Math.max(0, Math.min(atmIndex - 4, strikes.length - total))
  return strikes.slice(start, start + total)
}

function renderOptions(chain) {
  const wrap = $('chainWrap')
  const filter = $('strikeFilter').value.trim()
  const spot = state.spot?.[state.underlying]
  const strikes = filter
    ? chain.strikes.filter(s => String(s.strike).includes(filter)).slice(0, 20)
    : pickAroundAtm(chain.strikes, spot)

  if (!strikes.length) {
    wrap.innerHTML = '<p class="muted small">No strikes match this filter.</p>'
    state.quoteIds = []
    return
  }

  const atmStrike = Number.isFinite(spot) && spot > 0
    ? strikes.reduce((best, s) => Math.abs(s.strike - spot) < Math.abs(best.strike - spot) ? s : best, strikes[0]).strike
    : null

  const rows = strikes.map(s => {
    const isAtm = atmStrike !== null && s.strike === atmStrike
    return `
    <tr class="${isAtm ? 'atm-row' : ''}">
      ${actionCell(s.ce, s.strike, 'CE')}
      ${priceCell(s.ce)}
      <td class="mono strike">${s.strike}${isAtm ? '<span class="atm-tag">ATM</span>' : ''}</td>
      ${priceCell(s.pe)}
      ${actionCell(s.pe, s.strike, 'PE')}
    </tr>`
  }).join('')

  wrap.innerHTML = `<div class="chain-scroll">${table(['CALL', 'CE LTP', 'Strike', 'PE LTP', 'PUT'], rows)}</div>`
  bindLegActions(wrap)

  // Chart buttons on option legs
  wrap.querySelectorAll('.chart-leg').forEach(btn => {
    btn.addEventListener('click', () => {
      showOptionChart(btn.dataset.security, btn.dataset.segment, btn.dataset.label)
    })
  })

  state.quoteSegment = chain.exchangeSegment
  state.quoteIds = strikes.flatMap(s => [s.ce?.securityId, s.pe?.securityId]).filter(Boolean)
  loadQuotes()
}

function renderFutures() {
  const wrap = $('chainWrap')
  const underlying = currentUnderlying()
  const futures = (underlying?.futures || []).slice(0, 12)

  if (!futures.length) {
    wrap.innerHTML = '<p class="muted small">No futures found.</p>'
    state.quoteIds = []
    return
  }

  const rows = futures.map(f => {
    const pick = { securityId: f.securityId, segment: underlying.exchangeSegment, label: f.symbol, lotSize: f.lotSize }
    const attr = esc(JSON.stringify(pick))
    return `<tr>
      <td class="mono">${esc(f.symbol)}</td>
      <td>${esc(f.label)}</td>
      <td class="mono">${esc(f.lotSize ?? '—')}</td>
      <td class="leg-price" data-quote="${esc(f.securityId)}"><span class="ltp">—</span><span class="chg"></span></td>
      <td class="leg-actions">
        <button type="button" class="bs buy" data-side="BUY" data-pick="${attr}">B</button>
        <button type="button" class="bs sell" data-side="SELL" data-pick="${attr}">S</button>
      </td>
    </tr>`
  }).join('')

  wrap.innerHTML = table(['Future', 'Expiry', 'Lot size', 'LTP', ''], rows)
  bindLegActions(wrap)

  state.quoteSegment = underlying.exchangeSegment
  state.quoteIds = futures.map(f => f.securityId)
  loadQuotes()
}

function bindLegActions(root) {
  root.querySelectorAll('[data-pick]').forEach(button => {
    button.addEventListener('click', () => {
      let pick
      try {
        pick = JSON.parse(button.dataset.pick)
      } catch {
        return
      }
      applyPick(pick, button.dataset.side)
    })
  })
}

function applyPick(pick, side) {
  if (side === 'BUY' || side === 'SELL') $('transactionType').value = side
  $('securityId').value = pick.securityId
  if (pick.segment && ALLOWED_SEGMENTS.includes(pick.segment)) {
    $('exchangeSegment').value = pick.segment
  }
  const productSwitched = syncProductForSegment($('exchangeSegment').value)

  const quote = state.quotes?.[pick.securityId]
  if (quote && $('orderType').value === 'LIMIT') {
    $('price').value = quote.ltp.toFixed(2)
  }

  // Set lots to 1, calculate and show units
  if (pick.lotSize) {
    state.currentLotSize = pick.lotSize
    $('lots').value = 1
    updateLotHint(pick.lotSize)
  } else {
    state.currentLotSize = 1
    $('lots').value = 1
    $('lotHint').textContent = 'Lot size unknown'
  }

  const bits = [`Selected: ${side || ''} ${pick.label}`.replace(/\s+/g, ' '), `security ID ${pick.securityId}`]
  if (productSwitched) bits.push(`product switched to ${$('productType').value} (${$('exchangeSegment').value} allows ${allowedProducts($('exchangeSegment').value).join('/')})`)
  if (pick.lotSize) bits.push(`1 lot = ${pick.lotSize} units`)
  if (quote) bits.push(`LTP ${quote.ltp.toFixed(2)}`)
  $('selectedInstrument').textContent = bits.join(' · ')

  const panel = $('orderPanel')
  panel.scrollIntoView({ behavior: 'smooth', block: 'start' })
  panel.classList.add('flash')
  setTimeout(() => panel.classList.remove('flash'), 1000)
}

function updateLotHint(lotSize) {
  const lots = Number($('lots').value) || 1
  const units = lots * lotSize
  $('lotHint').textContent = `${lots} lot${lots > 1 ? 's' : ''} = ${units} units`
  renderLotQuick(lots)
}

function renderLotQuick(currentLots) {
  const container = $('lotQuick')
  if (!container) return
  const presets = [1, 2, 5, 10, 20, 50]
  container.innerHTML = presets.map(n =>
    `<button type="button" class="lot-quick-btn${n === currentLots ? ' active' : ''}" data-lots="${n}">${n}</button>`
  ).join('')
  container.querySelectorAll('.lot-quick-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const n = Number(btn.dataset.lots)
      $('lots').value = n
      updateLotHint(state.currentLotSize)
    })
  })
}

/* ---------- live quotes ---------- */

async function loadQuotes({ manual = false } = {}) {
  if (state.quotePlanMissing && !manual) return

  const ids = state.quoteIds || []
  const segment = state.quoteSegment
  if (!ids.length || !segment) return

  try {
    const out = await api('/api/quotes', {
      method: 'POST',
      body: JSON.stringify({ segment, securityIds: ids }),
    })
    state.quotes = out.quotes || {}
    state.quoteError = null
    state.quoteAt = out.at
    state.quoteAccount = out.account
    applyQuotes()
    renderQuoteStatus()
    startQuotePolling()
  } catch (err) {
    state.quoteError = err
    state.quoteAt = null
    if (err.code === 'DATA_PLAN') state.quotePlanMissing = true
    stopQuotePolling()
    renderQuoteStatus()
  }
}

function applyQuotes() {
  document.querySelectorAll('[data-quote]').forEach(cell => {
    const quote = state.quotes?.[cell.dataset.quote]
    const ltp = cell.querySelector('.ltp')
    const chg = cell.querySelector('.chg')
    if (!ltp) return
    if (!quote) {
      ltp.textContent = '—'
      ltp.className = 'ltp'
      if (chg) chg.textContent = ''
      return
    }
    ltp.textContent = Number(quote.ltp).toFixed(2)
    ltp.className = `ltp ${quote.stale ? 'muted-price' : quote.change > 0 ? 'up' : quote.change < 0 ? 'down' : ''}`
    if (chg) {
      chg.textContent = quote.pct == null ? (quote.stale ? 'close' : '') : `${quote.pct > 0 ? '+' : ''}${quote.pct.toFixed(2)}%`
      chg.className = `chg ${quote.pct > 0 ? 'up' : quote.pct < 0 ? 'down' : ''}`
    }
  })
}

function renderQuoteStatus() {
  const el = $('quoteStatus')
  if (!el) return

  if (state.quoteError) {
    const err = state.quoteError
    el.className = 'quote-status bad'
    el.textContent = err.code === 'DATA_PLAN'
      ? 'LTP needs Dhan Data API (₹499 + GST/month). Dhan Web → Profile → Get Trading & Data APIs → Data APIs. Strike selection still works without it.'
      : `Live prices unavailable: ${err.message}`
    return
  }

  if (!state.quoteAt) {
    el.className = 'quote-status'
    el.textContent = 'Fetching live prices…'
    return
  }

  el.className = 'quote-status good'
  el.textContent = `Prices ${new Date(state.quoteAt).toLocaleTimeString('en-IN')}${state.quoteAccount ? ' · ' + state.quoteAccount : ''} · auto-refresh 5s`
}

function startQuotePolling() {
  if (state.quoteTimer || state.quoteError) return
  state.quoteTimer = setInterval(() => {
    if (document.hidden) return
    loadQuotes()
  }, 5000)
}

function stopQuotePolling() {
  if (state.quoteTimer) {
    clearInterval(state.quoteTimer)
    state.quoteTimer = null
  }
}

function syncPriceField() {
  $('priceWrap').hidden = $('orderType').value !== 'LIMIT'
}

// Exit position modal
let exitPos = null
let exitPositions = [] // for close all

function openExitModal(pos) {
  exitPos = pos
  exitPositions = [pos] // single position mode
  const avail = Math.abs(pos.netQty || 0)
  populateExitAccountSelect(pos.account)
  $('exitSymbol').textContent = `${pos.tradingSymbol || pos.securityId} · ${pos.productType} · ${pos.netQty > 0 ? 'LONG' : 'SHORT'} ${avail}`
  $('exitAvailQty').value = avail
  $('exitQty').value = avail
  $('exitQty').max = avail
  $('exitOrderType').value = 'MARKET'
  onExitOrderTypeChange()
  $('exitError').hidden = true
  $('exitError').textContent = ''
  $('exitAllConfirm').hidden = true
  $('exitModal').hidden = false
}

function openExitAllModal(account, positions) {
  exitPos = null
  exitPositions = positions // close all mode
  populateExitAccountSelect(account)
  $('exitSymbol').textContent = `Closing ALL ${positions.length} position(s) for ${account}`
  $('exitAvailQty').value = ''
  $('exitQty').value = ''
  $('exitQty').max = ''
  $('exitOrderType').value = 'MARKET'
  onExitOrderTypeChange()
  $('exitError').hidden = true
  $('exitError').textContent = ''
  $('exitQty').disabled = true
  $('exitOrderType').disabled = true
  $('exitPrice').disabled = true
  $('exitTriggerPrice').disabled = true
  $('exitAvailQty').hidden = true
  const availLabel = $('exitAvailQty').previousElementSibling
  if (availLabel) availLabel.hidden = true
  $('exitAllConfirm').hidden = false
  $('exitConfirm').hidden = true
  $('exitModal').hidden = false
}

function populateExitAccountSelect(selectedAccount) {
  const select = $('exitAccount')
  const accounts = state.config.accounts.map(a => a.label)
  select.innerHTML = accounts.map(a => `<option value="${a}"${a === selectedAccount ? ' selected' : ''}>${a}</option>`).join('')
}

function closeExitModal() {
  $('exitModal').hidden = true
  $('exitQty').disabled = false
  $('exitOrderType').disabled = false
  $('exitPrice').disabled = false
  $('exitTriggerPrice').disabled = false
  $('exitAvailQty').hidden = false
  const availLabel = $('exitAvailQty').previousElementSibling
  if (availLabel) availLabel.hidden = false
  $('exitAllConfirm').hidden = true
  $('exitConfirm').hidden = false
  exitPos = null
  exitPositions = []
}

function onExitOrderTypeChange() {
  const type = $('exitOrderType').value
  $('exitPriceWrap').hidden = type !== 'LIMIT'
  $('exitSLWrap').hidden = type !== 'SL'
  if (type === 'LIMIT') $('exitPrice').focus()
  if (type === 'SL') $('exitTriggerPrice').focus()
}

async function confirmExitPosition() {
  if (!exitPos) return
  const btn = $('exitConfirm')
  const type = $('exitOrderType').value
  const qty = Number($('exitQty').value)
  const avail = Number($('exitAvailQty').value)

  if (!qty || qty < 1 || qty > avail) {
    $('exitError').textContent = `Enter valid qty (1–${avail})`
    $('exitError').hidden = false
    return
  }

  let price = 0
  let triggerPrice = undefined
  if (type === 'LIMIT') {
    price = Number($('exitPrice').value)
    if (!(price > 0)) { $('exitError').textContent = 'Enter limit price'; $('exitError').hidden = false; return }
  } else if (type === 'SL') {
    triggerPrice = Number($('exitTriggerPrice').value)
    if (!(triggerPrice > 0)) { $('exitError').textContent = 'Enter trigger price'; $('exitError').hidden = false; return }
  }

  // Determine opposite side to close position
  const side = exitPos.netQty > 0 ? 'SELL' : 'BUY'
  const order = {
    transactionType: side,
    exchangeSegment: exitPos.exchangeSegment,
    productType: exitPos.productType,
    orderType: type,
    validity: 'DAY',
    securityId: String(exitPos.securityId),
    quantity: qty,
    price,
    triggerPrice,
    accounts: [exitPos.account],
  }

  btn.disabled = true
  btn.textContent = 'Exiting…'
  try {
    const out = await api('/api/orders/place', { method: 'POST', body: JSON.stringify({ ...order, confirm: true }) })
    const res = out.results?.[0]
    if (res?.ok) {
      closeExitModal()
      refreshPositions()
    } else {
      $('exitError').textContent = res?.error || 'Exit failed'
      $('exitError').hidden = false
    }
  } catch (err) {
    $('exitError').textContent = err.message
    $('exitError').hidden = false
  } finally {
    btn.disabled = false
    btn.textContent = 'Exit Position'
  }
}

async function confirmExitAllPositions() {
  if (!exitPositions.length) return
  const btn = $('exitAllConfirm')
  const account = $('exitAccount').value
  const type = $('exitOrderType').value

  let price = 0
  let triggerPrice = undefined
  if (type === 'LIMIT') {
    price = Number($('exitPrice').value)
    if (!(price > 0)) { $('exitError').textContent = 'Enter limit price'; $('exitError').hidden = false; return }
  } else if (type === 'SL') {
    triggerPrice = Number($('exitTriggerPrice').value)
    if (!(triggerPrice > 0)) { $('exitError').textContent = 'Enter trigger price'; $('exitError').hidden = false; return }
  }

  btn.disabled = true
  btn.textContent = 'Closing All…'

  const orders = exitPositions.map(pos => {
    const side = pos.netQty > 0 ? 'SELL' : 'BUY'
    const qty = Math.abs(pos.netQty || 0)
    return {
      transactionType: side,
      exchangeSegment: pos.exchangeSegment,
      productType: pos.productType,
      orderType: type,
      validity: 'DAY',
      securityId: String(pos.securityId),
      quantity: qty,
      price,
      triggerPrice,
      accounts: [pos.account],
    }
  })

  try {
    let allOk = true
    for (let i = 0; i < orders.length; i += 1) {
      const order = orders[i]
      const pos = exitPositions[i]
      const out = await api('/api/orders/place', { method: 'POST', body: JSON.stringify({ ...order, confirm: true }) })
      const res = out.results?.[0]
      if (!res?.ok) {
        allOk = false
        $('exitError').textContent = `${pos?.tradingSymbol || pos?.securityId || 'Order'}: ${res?.error || 'Failed'}`
        $('exitError').hidden = false
        break
      }
    }
    if (allOk) {
      closeExitModal()
      refreshPositions()
    }
  } catch (err) {
    $('exitError').textContent = err.message
    $('exitError').hidden = false
  } finally {
    btn.disabled = false
    btn.textContent = 'Close All Positions'
  }
}

function collect() {
  const orderType = $('orderType').value
  const lots = Number($('lots').value) || 1
  const quantity = lots * state.currentLotSize
  return {
    transactionType: $('transactionType').value,
    exchangeSegment: $('exchangeSegment').value,
    productType: $('productType').value,
    orderType,
    validity: $('validity').value,
    securityId: $('securityId').value.trim(),
    quantity,
    price: orderType === 'LIMIT' ? Number($('price').value) : 0,
    triggerPrice: $('triggerPrice').value === '' ? undefined : Number($('triggerPrice').value),
    accounts: [...state.selected],
  }
}

function validateLocally(order) {
  const problems = []
  if (!order.accounts.length) problems.push('select at least one account')
  if (!/^\d+$/.test(order.securityId)) problems.push('select or enter a numeric security ID')
  if (!Number.isInteger(order.quantity) || order.quantity < 1) problems.push('quantity must be a positive whole number')
  if (order.orderType === 'LIMIT' && !(order.price > 0)) problems.push('limit price must be greater than 0')
  const products = allowedProducts(order.exchangeSegment)
  if (!products.includes(order.productType)) {
    problems.push(`${order.productType} is not allowed for ${order.exchangeSegment}; use ${products.join(' or ')}`)
  }
  if (!EQUITY_SEGMENTS.has(order.exchangeSegment) && state.currentLotSize > 1 && order.quantity % state.currentLotSize !== 0) {
    problems.push(`quantity must be a multiple of the lot size (${state.currentLotSize})`)
  }
  return problems
}

async function previewOrders() {
  const order = collect()
  const problems = validateLocally(order)
  if (problems.length) return showMessage(problems.join('\n'), 'Check order')

  const button = $('preview')
  button.disabled = true
  try {
    const out = await api('/api/orders/preview', { method: 'POST', body: JSON.stringify(order) })
    renderPreview(out)
  } catch (err) {
    showMessage(err.message)
  } finally {
    button.disabled = false
  }
}

function renderPreview(out) {
  $('previewPanel').hidden = false
  $('previewMeta').textContent = `${out.mode.toUpperCase()}${out.dryRun ? ' · dry run' : ''} · ${out.id}`

  const rows = out.orders.map(item => `
    <tr>
      <td>${esc(item.label)}</td>
      <td><span class="badge ${esc(item.env)}">${esc(String(item.env || '').toUpperCase())}</span></td>
      <td class="mono">${esc(item.payload.dhanClientId)}</td>
      <td class="mono">${esc(item.payload.securityId)}</td>
      <td>${esc(item.payload.quantity)}</td>
      <td>${item.payload.orderType === 'LIMIT' ? money(item.payload.price) : 'MARKET'}</td>
      <td class="mono small">${esc(item.payload.correlationId)}</td>
    </tr>`).join('')

  $('previewBody').innerHTML = table(
    ['Account', 'Env', 'Client ID', 'Security ID', 'Qty', 'Price', 'Correlation ID'],
    rows
  )
  $('previewPanel').scrollIntoView({ behavior: 'smooth', block: 'start' })
}

async function placeOrders() {
  const order = collect()
  const problems = validateLocally(order)
  if (problems.length) return showMessage(problems.join('\n'), 'Check order')

  const summary = [
    `${order.transactionType} ${order.quantity} × security ${order.securityId}`,
    `${order.exchangeSegment} · ${order.productType} · ${order.orderType}${order.orderType === 'LIMIT' ? ' @ ' + order.price : ''}`,
    `${order.accounts.length} account(s): ${order.accounts.join(', ')}`,
    `Mode: ${state.config.mode.toUpperCase()}`,
  ].join('\n')

  if (!(await askConfirm({ title: 'Place this order?', text: summary, okLabel: 'Place orders' }))) return

  const button = $('place')
  button.disabled = true
  button.textContent = 'Placing…'
  try {
    const out = await api('/api/orders/place', {
      method: 'POST',
      body: JSON.stringify({ ...order, confirm: true }),
    })
    state.batch = out
    renderBatch(out)
    refreshLog()
    refreshPositions()
  } catch (err) {
    showMessage(err.message, 'Order failed')
  } finally {
    button.disabled = false
    button.textContent = 'Place orders'
  }
}

function statusCell(result) {
  if (result.dryRun) return '<span class="pill">dry run</span>'
  const status = String(result.orderStatus || result.status || '').toUpperCase()
  if (result.ok === false) return `<span class="pill bad">failed${result.errorCode ? ' · ' + esc(result.errorCode) : ''}</span>`
  if (/CANCEL/.test(status)) return '<span class="pill bad">cancelled</span>'
  if (/REJECT|EXPIR/.test(status)) return `<span class="pill bad">${esc(status.toLowerCase())}</span>`
  if (status === 'TRADED') return '<span class="pill good">filled</span>'
  return '<span class="pill good">placed</span>'
}

function renderBatch(batch) {
  $('resultsPanel').hidden = false
  $('resultsTitle').textContent = batch.dryRun ? `Order Book · Dry run · ${batch.id}` : `Order Book · ${batch.id}`

  const ok = batch.results.filter(r => r.ok === true).length
  const failed = batch.results.filter(r => r.ok === false).length
  const cancelled = batch.results.filter(r => /CANCEL/i.test(String(r.orderStatus || ''))).length
  const meta = batch.dryRun
    ? 'No orders were sent to Dhan.'
    : `${ok - cancelled} placed${cancelled ? ` · ${cancelled} cancelled` : ''}${failed ? ` · ${failed} failed` : ''} · ${String(batch.mode).toUpperCase()}`

  const rows = batch.results.map(result => {
    const status = String(result.orderStatus || result.status || '').toUpperCase()
    const canCancel = result.ok && ['PENDING', 'TRANSIT', 'PART_TRADED'].includes(status)
    const action = canCancel
      ? `<button type="button" class="cancel-order-btn" data-cancel-label="${esc(result.label)}" data-cancel-order="${esc(result.orderId)}">Cancel</button>`
      : '—'
    return `
    <tr>
      <td>${esc(result.label)}</td>
      <td>${statusCell(result)}</td>
      <td class="mono">${esc(result.orderId || '—')}</td>
      <td>${esc(result.orderStatus || result.status || '—')}</td>
      <td>${result.latencyMs != null ? esc(result.latencyMs) + ' ms' : '—'}</td>
      <td class="small muted">${esc(result.error || '')}</td>
      <td>${action}</td>
    </tr>`
  }).join('')

  $('resultsBody').innerHTML =
    `<p class="muted small">${esc(meta)}</p>` +
    table(['Account', 'Result', 'Order ID', 'Status', 'Latency', 'Error', 'Action'], rows)

  $('resultsBody').querySelectorAll('[data-cancel-order]').forEach(btn => {
    btn.addEventListener('click', () => cancelPlacedOrder(btn.dataset.cancelLabel, btn.dataset.cancelOrder))
  })

  const statusError = $('orderBookStatusError')
  if (statusError) {
    statusError.textContent = batch.statusError || ''
    statusError.hidden = !batch.statusError
  }
  $('refreshStatus').hidden = batch.dryRun || !batch.results.some(r => r.orderId)
  $('resultsPanel').scrollIntoView({ behavior: 'smooth', block: 'start' })
}

async function cancelPlacedOrder(label, orderId) {
  if (!(await askConfirm({
    title: 'Cancel order?',
    text: `Cancel order ${orderId} for ${label} on Dhan?`,
    okLabel: 'Cancel order',
  }))) return
  try {
    await api('/api/orders/cancel', {
      method: 'POST',
      body: JSON.stringify({ label, orderId, confirm: true }),
    })
    // Dhan can briefly keep returning TRANSIT right after a cancel succeeds.
    // Keep the Results window open and poll until CANCELLED is confirmed.
    const batch = state.batch
    for (let i = 0; i < 6; i += 1) {
      await refreshStatus(batch, true)
      const row = batch?.results?.find(r => r.label === label && String(r.orderId) === String(orderId))
      if (row && /CANCEL|TRADED|REJECT|EXPIR/i.test(String(row.orderStatus || ''))) break
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    await refreshLog()
  } catch (err) {
    showMessage(err.message, 'Cancel failed')
    await refreshStatus()
  }
}

function applyStatusUpdates(batch, updates) {
  const problems = []
  for (const update of updates || []) {
    const row = (batch.results || []).find(
      r => r.label === update.label && String(r.orderId) === String(update.orderId)
    )
    if (!row) continue
    if (!update.ok) {
      if (update.error) problems.push(`${update.orderId}: ${update.error}`)
      // Cancelled orders can vanish from Dhan's day order book while a stale
      // TRANSIT snapshot remains in our log — don't keep claiming TRANSIT.
      if (update.notFound && /TRANSIT|PENDING|PART_TRADED/i.test(String(row.orderStatus || ''))) {
        row.orderStatus = 'NOT FOUND (likely cancelled)'
        row.statusCheckedAt = new Date().toISOString()
      }
      continue
    }
    row.orderStatus = update.status || row.orderStatus
    row.filledQty = update.filledQty
    row.avgPrice = update.avgPrice
    row.statusCheckedAt = new Date().toISOString()
  }
  batch.statusError = problems.length ? `Status check: ${problems.join(' · ')}` : ''
  return problems
}

function statusRequestFor(batch) {
  return (batch.results || [])
    .filter(r => r.orderId)
    .map(r => ({
      label: r.label,
      orderId: r.orderId,
      correlationId: r.payload?.correlationId || undefined,
      batchId: batch.id,
    }))
}

async function refreshStatus(batch = state.batch, quiet = false) {
  if (!batch) return
  const orders = statusRequestFor(batch)
  if (orders.length === 0) return

  const button = $('refreshStatus')
  button.disabled = true
  try {
    const out = await api('/api/orders/status', { method: 'POST', body: JSON.stringify({ orders }) })
    const problems = applyStatusUpdates(batch, out.results)
    if (state.batch?.id === batch.id) renderBatch(batch)
    refreshLog({ sync: false })
    if (!quiet && problems.length) showMessage(problems.join('\n'), 'Status check failed')
  } catch (err) {
    if (!quiet) showMessage(err.message)
  } finally {
    button.disabled = false
  }
}

async function refreshPositions({ silent = false } = {}) {
  if (!state.config?.accounts?.length) return
  const body = { accounts: state.selected.size ? [...state.selected] : state.config.accounts.map(a => a.label) }
  const btn = $('refreshPositions')
  if (!silent) { btn.disabled = true; btn.textContent = '…' }
  try {
    const out = await api('/api/positions', { method: 'POST', body: JSON.stringify(body) })
    renderPositions(out)
  } catch (err) {
    $('positionsStatus').textContent = `Positions unavailable: ${err.message}`
    $('positionsStatus').className = 'hint bad'
  } finally {
    if (!silent) { btn.disabled = false; btn.textContent = 'Refresh' }
  }
}

function renderPositions(out) {
  const mtm = Number(out?.totals?.mtm || 0)
  const realized = Number(out?.totals?.realized || 0)
  const unrealized = Number(out?.totals?.unrealized || 0)
  const mtmEl = $('mtmTotal')
  mtmEl.textContent = `MTM ${mtm >= 0 ? '+' : ''}₹${mtm.toFixed(2)}`
  mtmEl.className = `mtm-total ${mtm > 0 ? 'up' : mtm < 0 ? 'down' : ''}`

  const rows = []
  for (const r of (out.results || [])) {
    if (!r.ok) {
      rows.push(`<tr><td>${esc(r.label)}</td><td colspan="8" class="muted small">${esc(r.error || 'error')}</td></tr>`)
      continue
    }
    for (const p of (r.positions || [])) {
      const pnl = (p.realizedProfit || 0) + (p.unrealizedProfit || 0)
      const netQty = Math.abs(p.netQty || 0)
      const showExit = netQty > 0
      rows.push(`<tr>
        <td>${esc(r.label)}</td>
        <td class="mono small">${esc(p.tradingSymbol || p.securityId)}</td>
        <td>${esc(p.productType)}</td>
        <td class="${p.netQty > 0 ? 'up' : p.netQty < 0 ? 'down' : ''}">${p.netQty > 0 ? 'LONG' : p.netQty < 0 ? 'SHORT' : 'CLOSED'} ${esc(p.netQty)}</td>
        <td>${esc(p.buyAvg ? Number(p.buyAvg).toFixed(2) : '—')}</td>
        <td>${esc(p.sellAvg ? Number(p.sellAvg).toFixed(2) : '—')}</td>
        <td class="${p.unrealizedProfit > 0 ? 'up' : p.unrealizedProfit < 0 ? 'down' : ''}">${Number(p.unrealizedProfit).toFixed(2)}</td>
        <td class="${p.realizedProfit > 0 ? 'up' : p.realizedProfit < 0 ? 'down' : ''}">${Number(p.realizedProfit).toFixed(2)}</td>
        <td class="${pnl > 0 ? 'up' : pnl < 0 ? 'down' : ''}"><strong>${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}</strong></td>
        <td>${showExit ? `<button class="exit-btn ghost small-btn" type="button" data-pos='${esc(JSON.stringify({ ...p, account: r.label, accountEnv: r.env }))}'>Exit</button>` : '<span class="muted small">—</span>'}</td>
      </tr>`)
    }
    if (!r.positions?.length) {
      rows.push(`<tr><td>${esc(r.label)}</td><td colspan="8" class="muted small">No open/day positions</td></tr>`)
    }
  }

  $('positionsStatus').textContent = `Realized ₹${realized.toFixed(2)} · Unrealized ₹${unrealized.toFixed(2)} · Updated ${new Date(out.at).toLocaleTimeString('en-IN')}`
  $('positionsStatus').className = 'hint'
  // Build account groups for Close All buttons
  const accountGroups = {}
  for (const r of (out.results || [])) {
    if (!r.ok || !r.positions?.length) continue
    const openPositions = r.positions.filter(p => Math.abs(p.netQty || 0) > 0)
    if (openPositions.length) accountGroups[r.label] = openPositions
  }

  // Add Close All row per account at the end
  for (const [account, positions] of Object.entries(accountGroups)) {
    rows.push(`<tr class="close-all-row">
      <td colspan="9" style="text-align:right;padding:8px 12px;background:rgba(239,68,68,0.08);">
        <button class="exit-all-btn danger small-btn" type="button" data-account="${esc(account)}" data-pos='${esc(JSON.stringify(positions))}'>
          Close All (${positions.length} position${positions.length > 1 ? 's' : ''}) for ${account}
        </button>
      </td>
    </tr>`)
  }

  $('positionsBody').innerHTML = rows.length
    ? table(['Account', 'Symbol', 'Product', 'Position', 'Buy avg', 'Sell avg', 'Unrealized', 'Realized', 'P&L', 'Action'], rows.join(''))
    : '<p class="muted small">No positions.</p>'

  // Bind exit buttons
  document.querySelectorAll('.exit-btn').forEach(btn => {
    btn.addEventListener('click', () => openExitModal(JSON.parse(btn.dataset.pos)))
  })
  document.querySelectorAll('.exit-all-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const account = btn.dataset.account
      const positions = JSON.parse(btn.dataset.pos)
      openExitAllModal(account, positions)
    })
  })
}

let positionsTimer = null
function startPositionsAutoRefresh() {
  if (positionsTimer) clearInterval(positionsTimer)
  positionsTimer = setInterval(() => {
    if ($('autoPositions')?.checked && !document.hidden) refreshPositions({ silent: true })
  }, 5000)
}

function renderLogRows(batches) {
  if (batches.length === 0) {
    $('log').innerHTML = '<p class="muted small">No batches yet.</p>'
    return
  }

  $('log').innerHTML = batches.map(batch => {
    const results = batch.results || []
    const ok = results.filter(r => r.ok === true).length
    const failed = results.filter(r => r.ok === false).length
    const cancelled = results.filter(r => /CANCEL/i.test(String(r.orderStatus || ''))).length
    const statuses = [...new Set(results.map(r => r.orderStatus).filter(Boolean))].join(', ')
    const badgeText = cancelled ? `${cancelled} cancelled${failed ? ` · ${failed} failed` : ''}` : `${ok} ok${failed ? ` · ${failed} failed` : ''}`
    const order = batch.order || {}
    return `<button type="button" class="log-row" data-batch="${esc(batch.id)}">
      <span class="mono">${esc(new Date(batch.createdAt).toLocaleString())}</span>
      <span class="badge ${esc(batch.mode)}">${esc(String(batch.mode).toUpperCase())}</span>
      <span>${esc(order.transactionType || '')} ${esc(order.quantity ?? '')} × ${esc(order.securityId || '')}</span>
      <span class="muted">${esc(order.exchangeSegment || '')} · ${esc(order.productType || '')}${statuses ? ` · ${esc(statuses)}` : ''}</span>
      <span class="pill ${failed || cancelled ? 'bad' : 'good'}">${esc(badgeText)}</span>
    </button>`
  }).join('')

  document.querySelectorAll('[data-batch]').forEach(el => {
    el.addEventListener('click', () => {
      const batch = batches.find(b => b.id === el.dataset.batch)
      if (batch) {
        state.batch = batch
        renderBatch(batch)
        refreshStatus(batch)
      }
    })
  })
}

async function refreshLog({ sync = true } = {}) {
  try {
    const out = await api('/api/orders/log?limit=20')
    const batches = out.batches || []
    renderLogRows(batches)
    if (!sync) return

    // Keep the Order Book accurate even if orders were cancelled in Dhan app/web.
    const orders = []
    for (const batch of batches) {
      for (const req of statusRequestFor(batch)) {
        if (orders.length < 25) orders.push(req)
      }
    }
    if (orders.length === 0) return
    const statusOut = await api('/api/orders/status', {
      method: 'POST',
      body: JSON.stringify({ orders }),
    })
    const byBatch = new Map()
    for (const update of statusOut.results || []) {
      if (!update.batchId) continue
      if (!byBatch.has(update.batchId)) byBatch.set(update.batchId, [])
      byBatch.get(update.batchId).push(update)
    }
    for (const [batchId, updates] of byBatch) {
      const batch = batches.find(b => b.id === batchId)
      if (batch) applyStatusUpdates(batch, updates)
    }
    renderLogRows(batches)
    if (state.batch) {
      const live = batches.find(b => b.id === state.batch.id)
      if (live) {
        state.batch = live
        renderBatch(live)
      }
    }
  } catch (err) {
    $('log').innerHTML = `<p class="muted small">Cannot load log: ${esc(err.message)}</p>`
  }
}

function hideManualResults() {
  $('manualResults').hidden = true
  $('manualResults').innerHTML = ''
}

function onManualInput() {
  const query = $('manualSearch').value.trim()
  clearTimeout(manualTimer)
  if (query.length < 2) return hideManualResults()
  manualTimer = setTimeout(() => runManualSearch(query), 250)
}

async function runManualSearch(query) {
  try {
    const out = await api(`/api/instruments/search?q=${encodeURIComponent(query)}&limit=20`)
    const items = out.results || []
    if (items.length === 0) return hideManualResults()

    $('manualResults').innerHTML = items.map((item, index) => `
      <button type="button" class="search-item" data-index="${index}">
        <span class="mono">${esc(item.symbol)}</span>
        <span class="muted small">${esc(item.name)}</span>
        <span class="pill">${esc(item.exchangeSegment)}</span>
        <span class="mono small">${esc(item.securityId)}</span>
      </button>`).join('')
    $('manualResults').hidden = false

    $('manualResults').querySelectorAll('.search-item').forEach(button => {
      button.addEventListener('mousedown', event => {
        event.preventDefault()
        const item = items[Number(button.dataset.index)]
        $('securityId').value = item.securityId
        if (ALLOWED_SEGMENTS.includes(item.exchangeSegment)) {
          $('exchangeSegment').value = item.exchangeSegment
        }
        const productSwitched = syncProductForSegment($('exchangeSegment').value)
        $('selectedInstrument').textContent = `Selected: ${item.symbol} · security ID ${item.securityId} · ${item.exchangeSegment}` +
          (productSwitched ? ` · product switched to ${$('productType').value}` : '')
        $('manualSearch').value = `${item.symbol} — ${item.name}`
        hideManualResults()
      })
    })
  } catch (err) {
    $('manualResults').innerHTML = `<p class="muted small pad">${esc(err.message)}</p>`
    $('manualResults').hidden = false
  }
}

$('exchangeSegment').addEventListener('change', () => syncProductForSegment($('exchangeSegment').value))
$('orderType').addEventListener('change', syncPriceField)
$('preview').addEventListener('click', previewOrders)
$('place').addEventListener('click', placeOrders)
$('refreshStatus').addEventListener('click', refreshStatus)
$('previewClose').addEventListener('click', () => { $('previewPanel').hidden = true })
$('resultsClose').addEventListener('click', () => { $('resultsPanel').hidden = true })
$('refreshLog').addEventListener('click', refreshLog)
$('refreshPositions').addEventListener('click', () => refreshPositions())
$('autoPositions').addEventListener('change', () => { if ($('autoPositions').checked) refreshPositions() })
$('checkAccounts').addEventListener('click', checkAccounts)
$('setIpBtn').addEventListener('click', setIp)
$('checkConnection').addEventListener('click', checkConnection)
$('saveAccount').addEventListener('click', saveAccount)
// Confirm modal
$('confirmCancel').addEventListener('click', () => closeConfirm(false))
$('confirmModalClose').addEventListener('click', () => closeConfirm(false))
$('confirmOk').addEventListener('click', () => closeConfirm(true))
$('confirmModal').addEventListener('click', event => {
  if (event.target === $('confirmModal')) closeConfirm(false)
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return
  if (!$('confirmModal').hidden) closeConfirm(false)
  else if (!$('exitModal').hidden) closeExitModal()
})

// Exit modal
$('exitModalClose').addEventListener('click', closeExitModal)
$('exitCancel').addEventListener('click', closeExitModal)
$('exitOrderType').addEventListener('change', onExitOrderTypeChange)
$('exitConfirm').addEventListener('click', confirmExitPosition)
$('exitAllConfirm').addEventListener('click', confirmExitAllPositions)

$('lotPlus').addEventListener('click', () => {
  const lots = Number($('lots').value) || 1
  $('lots').value = lots + 1
  updateLotHint(state.currentLotSize)
})
$('lotMinus').addEventListener('click', () => {
  const lots = Number($('lots').value) || 1
  if (lots > 1) {
    $('lots').value = lots - 1
    updateLotHint(state.currentLotSize)
  }
})
$('lots').addEventListener('input', () => {
  updateLotHint(state.currentLotSize)
})
$('selectAll').addEventListener('click', () => selectAll(true))
$('selectNone').addEventListener('click', () => selectAll(false))
$('refreshQuotes').addEventListener('click', () => {
  state.quotePlanMissing = false
  state.quoteError = null
  renderQuoteStatus()
  loadQuotes({ manual: true })
})
$('acctToken').addEventListener('input', () => { state.lastEnv = null })
$('manualSearch').addEventListener('input', onManualInput)
$('expirySelect').addEventListener('change', refreshChain)
$('indexType').addEventListener('change', refreshChain)
$('strikeFilter').addEventListener('input', () => {
  if ($('indexType').value === 'OPTIONS' && state.chain) renderOptions(state.chain)
})
if ($('strikeFilter')) $('strikeFilter').placeholder = 'filter (e.g. 25900) — blank = 5 ATM strikes'

document.addEventListener('click', event => {
  if (event.target.id !== 'manualSearch' && !event.target.closest('#manualResults')) {
    hideManualResults()
  }
})

// PWA: offline shell only; /api responses are never cached by the service worker.
let deferredPrompt = null
const isIOS = /iPad|iPhone|iPod/.test(navigator.platform) || (navigator.userAgent.includes('Mac') && 'ontouchend' in document)

function showInstallBtn() {
  const btn = $('installBtn')
  const hint = $('iosInstallHint')
  if (!btn) return
  if (isIOS) {
    btn.hidden = true
    if (hint) hint.hidden = false
    return
  }
  if (deferredPrompt) {
    btn.hidden = false
  } else {
    btn.hidden = true
  }
}

async function installApp() {
  if (!deferredPrompt) return
  deferredPrompt.prompt()
  const { outcome } = await deferredPrompt.userChoice
  deferredPrompt = null
  showInstallBtn()
  if (outcome !== 'accepted') {
    // Silently ignore dismissal — the browser decides when to re-offer.
  }
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {})
  })
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault()
  deferredPrompt = event
  showInstallBtn()
})

if ($('installBtn')) {
  $('installBtn').addEventListener('click', installApp)
}

syncPriceField()
boot()

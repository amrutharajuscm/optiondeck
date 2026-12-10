const $ = id => document.getElementById(id)

let setupMode = false

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = { error: text } }
  if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
  return json
}

function showError(message) {
  const el = $('loginError')
  el.textContent = message
  el.hidden = !message
}

function enterSetupMode() {
  setupMode = true
  $('loginTitle').textContent = 'Create your login'
  $('loginSub').textContent = 'First run — choose the email and password you will use to open the order router.'
  $('confirmWrap').hidden = false
  $('submitBtn').textContent = 'Create login'
  $('password').setAttribute('autocomplete', 'new-password')
}

async function boot() {
  try {
    const status = await (await fetch('/api/auth/status')).json()
    if (status && status.hasUsers === false) enterSetupMode()
  } catch {
    showError('Cannot reach the server. Start it with npm start.')
  }
}

$('loginForm').addEventListener('submit', async event => {
  event.preventDefault()
  showError('')

  const email = $('email').value.trim()
  const password = $('password').value

  if (setupMode && password !== $('confirm').value) {
    showError('Passwords do not match')
    return
  }

  try {
    await post(setupMode ? '/api/auth/setup' : '/api/auth/login', { email, password })
    window.location.href = '/'
  } catch (err) {
    showError(err.message)
  }
})

boot()

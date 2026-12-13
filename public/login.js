const $ = id => document.getElementById(id)

let mode = 'login' // 'login' | 'signup'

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

function setMode(newMode) {
  mode = newMode
  const isLogin = mode === 'login'

  $('tabLogin').classList.toggle('active', isLogin)
  $('tabLogin').setAttribute('aria-selected', isLogin)
  $('tabSignup').classList.toggle('active', !isLogin)
  $('tabSignup').setAttribute('aria-selected', !isLogin)

  $('confirmWrap').hidden = isLogin
  $('submitBtn').textContent = isLogin ? 'Sign in' : 'Create account'
  $('loginTitle').textContent = isLogin ? 'Welcome back' : 'Create your account'
  $('loginSub').textContent = isLogin
    ? 'Sign in to access your multi-account order router.'
    : 'Create an account to access the order router.'
  $('password').setAttribute('autocomplete', isLogin ? 'current-password' : 'new-password')
  showError('')
}

async function handleSubmit(event) {
  event.preventDefault()
  showError('')

  const email = $('email').value.trim()
  const password = $('password').value

  if (mode === 'signup') {
    if (password !== $('confirm').value) {
      showError('Passwords do not match')
      return
    }
  }

  try {
    await post(mode === 'login' ? '/api/auth/login' : '/api/auth/signup', { email, password })
    window.location.href = '/'
  } catch (err) {
    showError(err.message)
  }
}

function setSignupVisible(visible) {
  $('tabSignup').hidden = !visible
}

async function boot() {
  try {
    const status = await (await fetch('/api/auth/status')).json()
    // Sign-up is only available for the first account (or if the owner enabled
    // it). Default to it on a fresh install, otherwise show only sign-in.
    const canSignup = status?.signupOpen !== false
    setSignupVisible(canSignup)
    if (status && status.hasUsers === false && canSignup) {
      setMode('signup')
    }
  } catch {
    showError('Cannot reach the server. Start it with npm start.')
  }

  $('tabLogin').addEventListener('click', () => setMode('login'))
  $('tabSignup').addEventListener('click', () => setMode('signup'))
  $('loginForm').addEventListener('submit', handleSubmit)
}

boot()

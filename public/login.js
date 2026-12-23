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
  $('userIdWrap').hidden = isLogin
  const scWrap = $('signupCodeWrap')
  if (scWrap) scWrap.hidden = isLogin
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

  const identifier = $('email').value.trim()
  const password = $('password').value

  if (mode === 'signup') {
    if (password !== $('confirm').value) {
      showError('Passwords do not match')
      return
    }
    const userId = $('userId').value.trim()
    if (userId && !/^[a-z0-9._-]{3,32}$/.test(userId.toLowerCase())) {
      showError('User ID must be 3–32 characters: letters, numbers, dot, underscore or hyphen')
      return
    }
  }

  try {
    const body = mode === 'login'
      ? { identifier, password }
      : { email: identifier, password, userId: $('userId').value.trim(), signupCode: $('signupCode').value.trim() }
    const result = await post(mode === 'login' ? '/api/auth/login' : '/api/auth/signup', body)
    if (mode === 'signup' && result && result.pendingApproval) {
      const el = $('loginError')
      el.textContent = result.message || 'Account created. Waiting for admin approval before you can sign in.'
      el.hidden = false
      el.style.color = '#7dd3a8'
      el.style.background = 'rgba(34,197,94,0.08)'
      el.style.borderColor = 'rgba(34,197,94,0.25)'
      setMode('login')
      $('email').value = identifier
      $('password').value = ''
      $('confirmPassword').value = ''
      return
    }
    window.location.href = '/'
  } catch (err) {
    const el = $('loginError')
    if (el) { el.style.color = ''; el.style.background = ''; el.style.borderColor = ''; }
    showError(err.message)
  }
}

function setSignupVisible(visible) {
  $('tabSignup').hidden = !visible
}

// PWA install prompt (Chrome/Android). iOS uses Share → “Add to Home Screen”.
let deferredPrompt = null
const isIOS = /iPad|iPhone|iPod/.test(navigator.platform) || (navigator.userAgent.includes('Mac') && 'ontouchend' in document)

function showInstallBtn() {
  const btn = $('installBtn')
  if (!btn) return
  if (isIOS) {
    btn.hidden = true
    return
  }
  btn.hidden = !deferredPrompt
}

async function installApp() {
  if (!deferredPrompt) return
  deferredPrompt.prompt()
  await deferredPrompt.userChoice
  deferredPrompt = null
  showInstallBtn()
}

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault()
  deferredPrompt = event
  showInstallBtn()
})

if ($('installBtn')) {
  $('installBtn').addEventListener('click', installApp)
}

async function boot() {
  try {
    const status = await (await fetch('/api/auth/status')).json()
    // Sign-up is only available for the first account (or if the owner enabled
    // it). Default to it on a fresh install, otherwise show only sign-in.
    const canSignup = status?.signupOpen !== false
    setSignupVisible(canSignup)

    if (canSignup && status?.signupCodeRequired) {
      const wrap = document.createElement('label')
      wrap.id = 'signupCodeWrap'
      wrap.hidden = true
      wrap.innerHTML = '<span>Invite code</span><input id="signupCode" type="text" placeholder="code" autocomplete="off" />'
      $('loginForm').appendChild(wrap)
    }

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

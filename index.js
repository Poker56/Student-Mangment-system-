const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const dataFile = path.join(dataDir, 'students.json');

// --- Authentication configuration -----------------------------------------
// Credentials are never hardcoded. Configure via environment variables:
//   AUTH_USERNAME       plain username (default: "admin")
//   AUTH_PASSWORD_HASH  output of `node scripts/hash-password.js <password>` (recommended)
//   AUTH_PASSWORD       plain-text password, hashed at startup (dev/testing only)
// If neither AUTH_PASSWORD_HASH nor AUTH_PASSWORD is set, a random password is
// generated at startup and printed once to the console/logs so the app never
// ships with a default credential.
const SCRYPT_KEYLEN = 64;
const SESSION_COOKIE = 'sms_session';
const SESSION_TTL_MS = Number(process.env.SESSION_TTL_MINUTES || 480) * 60 * 1000; // default 8h
const LOGIN_MAX_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes
const COOKIE_SECURE = process.env.COOKIE_SECURE !== 'false'; // set COOKIE_SECURE=false only for local http testing

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  const expected = Buffer.from(hash, 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

const authUsername = process.env.AUTH_USERNAME || 'admin';
let authPasswordHash = process.env.AUTH_PASSWORD_HASH || '';

if (!authPasswordHash && process.env.AUTH_PASSWORD) {
  authPasswordHash = hashPassword(process.env.AUTH_PASSWORD);
}

if (!authPasswordHash) {
  const generated = crypto.randomBytes(9).toString('base64url');
  authPasswordHash = hashPassword(generated);
  console.warn('='.repeat(72));
  console.warn('No AUTH_PASSWORD_HASH or AUTH_PASSWORD set. Generated a one-time');
  console.warn(`login for this run only -> username: ${authUsername}  password: ${generated}`);
  console.warn('Set AUTH_PASSWORD_HASH (see scripts/hash-password.js) for a stable login.');
  console.warn('='.repeat(72));
}

// In-memory session store: sessionId -> { username, expiresAt }
// Sessions do not persist across restarts by design (no database in this app).
const sessions = new Map();

// Basic in-memory login rate limiting per client IP.
const loginAttempts = new Map(); // ip -> { count, lockedUntil }

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return String(forwarded).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function isLockedOut(ip) {
  const entry = loginAttempts.get(ip);
  return Boolean(entry && entry.lockedUntil && entry.lockedUntil > Date.now());
}

function recordFailedLogin(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, lockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    entry.lockedUntil = Date.now() + LOGIN_LOCKOUT_MS;
    entry.count = 0;
  }
  loginAttempts.set(ip, entry);
}

function clearFailedLogins(ip) {
  loginAttempts.delete(ip);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  return header.split(';').reduce((acc, part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return acc;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) acc[key] = decodeURIComponent(value);
    return acc;
  }, {});
}

function createSession(username) {
  const id = crypto.randomBytes(32).toString('hex');
  sessions.set(id, { username, expiresAt: Date.now() + SESSION_TTL_MS });
  return id;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const id = cookies[SESSION_COOKIE];
  if (!id) return null;
  const session = sessions.get(id);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    sessions.delete(id);
    return null;
  }
  return { id, ...session };
}

function destroySession(req) {
  const cookies = parseCookies(req);
  const id = cookies[SESSION_COOKIE];
  if (id) sessions.delete(id);
}

function sessionCookieHeader(id, maxAgeSeconds) {
  const attrs = [
    `${SESSION_COOKIE}=${id}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (COOKIE_SECURE) attrs.push('Secure');
  return attrs.join('; ');
}

const initialStudents = [
  {
    id: 'stu-1001',
    name: 'Ananya Sharma',
    email: 'ananya.sharma@example.com',
    course: 'DevSecOps',
    year: '3rd Year',
    status: 'Active',
  },
  {
    id: 'stu-1002',
    name: 'Rahul Mehta',
    email: 'rahul.mehta@example.com',
    course: 'Cloud Security',
    year: '4th Year',
    status: 'Active',
  },
  {
    id: 'stu-1003',
    name: 'Sara Khan',
    email: 'sara.khan@example.com',
    course: 'Secure Coding',
    year: '2nd Year',
    status: 'On Hold',
  },
];

function ensureStore() {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o750 });
  }

  if (!fs.existsSync(dataFile)) {
    fs.writeFileSync(dataFile, JSON.stringify(initialStudents, null, 2), { mode: 0o640 });
  }
}

function readStudents() {
  ensureStore();
  return JSON.parse(fs.readFileSync(dataFile, 'utf8'));
}

function writeStudents(students) {
  fs.writeFileSync(dataFile, JSON.stringify(students, null, 2));
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// --- Small presentation helpers --------------------------------------------
// Deterministically map a name/course string to a color from a curated
// palette so the same student/course always renders with the same colour,
// without needing to store a color on each record.
const AVATAR_PALETTE = [
  ['#6366f1', '#8b5cf6'], // indigo -> violet
  ['#ec4899', '#f43f5e'], // pink -> rose
  ['#0ea5e9', '#6366f1'], // sky -> indigo
  ['#10b981', '#0ea5e9'], // emerald -> sky
  ['#f59e0b', '#f43f5e'], // amber -> rose
  ['#8b5cf6', '#ec4899'], // violet -> pink
];

const COURSE_PALETTE = [
  { bg: '#eef2ff', fg: '#4338ca' }, // indigo
  { bg: '#fdf2f8', fg: '#be185d' }, // pink
  { bg: '#ecfeff', fg: '#0e7490' }, // cyan
  { bg: '#f0fdf4', fg: '#15803d' }, // green
  { bg: '#fffbeb', fg: '#b45309' }, // amber
  { bg: '#f5f3ff', fg: '#6d28d9' }, // violet
];

function seedIndex(value, length) {
  const str = String(value || '');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return hash % length;
}

function initials(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = parts[0][0] || '';
  const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return (first + last).toUpperCase();
}

function avatarGradient(seed) {
  const [from, to] = AVATAR_PALETTE[seedIndex(seed, AVATAR_PALETTE.length)];
  return `linear-gradient(135deg, ${from}, ${to})`;
}

function courseColors(course) {
  return COURSE_PALETTE[seedIndex(course, COURSE_PALETTE.length)];
}

const STATUS_STYLES = {
  Active: { bg: '#dcfce7', fg: '#15803d', dot: '#22c55e' },
  'On Hold': { bg: '#fef3c7', fg: '#b45309', dot: '#f59e0b' },
  Graduated: { bg: '#ede9fe', fg: '#6d28d9', dot: '#8b5cf6' },
};

function statusStyle(status) {
  return STATUS_STYLES[status] || { bg: '#f1f5f9', fg: '#475569', dot: '#94a3b8' };
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(new URLSearchParams(body)));
    req.on('error', reject);
  });
}

function send(res, status, body, type = 'text/html; charset=utf-8', extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(303, { Location: location, ...extraHeaders });
  res.end();
}

function validateStudent(form) {
  const student = {
    name: String(form.get('name') || '').trim(),
    email: String(form.get('email') || '').trim().toLowerCase(),
    course: String(form.get('course') || '').trim(),
    year: String(form.get('year') || '').trim(),
    status: String(form.get('status') || '').trim(),
  };

  const errors = [];
  if (student.name.length < 2) errors.push('Name must contain at least 2 characters.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(student.email)) errors.push('Enter a valid email address.');
  if (student.course.length < 2) errors.push('Course must contain at least 2 characters.');
  if (!['1st Year', '2nd Year', '3rd Year', '4th Year'].includes(student.year)) errors.push('Choose a valid year.');
  if (!['Active', 'On Hold', 'Graduated'].includes(student.status)) errors.push('Choose a valid status.');

  return { student, errors };
}

function loginPage({ error = '', username = '' } = {}) {
  const errorPanel = error ? `<div class="alert"><p>${escapeHtml(error)}</p></div>` : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Sign In &middot; Student Management System</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Sora:wght@600;700;800&display=swap" rel="stylesheet" />
    <style>
      :root {
        color-scheme: dark;
        --ink: #f4f2fb;
        --muted: #b3aed6;
        --line: rgba(255, 255, 255, 0.16);
        --indigo: #8b7cf6;
        --violet: #a78bfa;
        --pink: #e9a8f2;
        --glass: rgba(255, 255, 255, 0.07);
        --shadow-lg: 0 40px 90px -30px rgba(20, 10, 50, 0.75);
      }

      * { box-sizing: border-box; }

      body {
        margin: 0;
        min-height: 100vh;
        display: grid;
        place-items: center;
        font-family: "Inter", ui-sans-serif, system-ui, -apple-system, sans-serif;
        color: var(--ink);
        position: relative;
        overflow: hidden;
        padding: 24px;
        background:
          linear-gradient(180deg, #100c22 0%, #211a41 22%, #362a5f 42%, #4c3d74 62%, #6c5a8f 82%, #8571a3 100%);
      }

      .stars {
        position: fixed;
        inset: 0;
        background-image:
          radial-gradient(1.4px 1.4px at 8% 12%, #fff, transparent),
          radial-gradient(1px 1px at 22% 28%, #fff, transparent),
          radial-gradient(1.2px 1.2px at 38% 8%, #fff, transparent),
          radial-gradient(1px 1px at 54% 22%, #fff, transparent),
          radial-gradient(1.6px 1.6px at 68% 6%, #fff, transparent),
          radial-gradient(1px 1px at 82% 18%, #fff, transparent),
          radial-gradient(1.2px 1.2px at 94% 30%, #fff, transparent),
          radial-gradient(1px 1px at 14% 42%, #fff, transparent),
          radial-gradient(1.4px 1.4px at 46% 38%, #fff, transparent),
          radial-gradient(1px 1px at 74% 44%, #fff, transparent),
          radial-gradient(1.2px 1.2px at 30% 55%, #fff, transparent),
          radial-gradient(1px 1px at 88% 50%, #fff, transparent);
        background-repeat: repeat;
        background-size: 340px 340px;
        opacity: 0.75;
        animation: twinkle 5s ease-in-out infinite;
        pointer-events: none;
      }

      @keyframes twinkle {
        0%, 100% { opacity: 0.55; }
        50% { opacity: 0.9; }
      }

      .field-glow {
        position: fixed;
        bottom: -10%;
        left: 50%;
        transform: translateX(-50%);
        width: 140%;
        height: 55%;
        background:
          radial-gradient(60% 100% at 20% 100%, rgba(139, 124, 246, 0.35), transparent),
          radial-gradient(50% 100% at 80% 100%, rgba(233, 168, 242, 0.28), transparent),
          radial-gradient(70% 100% at 50% 100%, rgba(76, 61, 116, 0.55), transparent);
        filter: blur(30px);
        pointer-events: none;
      }

      .card {
        position: relative;
        z-index: 1;
        width: 100%;
        max-width: 460px;
        padding: 46px 44px 40px;
        border-radius: 28px;
        background: var(--glass);
        border: 1px solid rgba(255, 255, 255, 0.18);
        backdrop-filter: blur(28px) saturate(160%);
        -webkit-backdrop-filter: blur(28px) saturate(160%);
        box-shadow: var(--shadow-lg);
        text-align: center;
        animation: rise 0.55s ease both;
      }

      @keyframes rise {
        from { opacity: 0; transform: translateY(16px); }
        to { opacity: 1; transform: translateY(0); }
      }

      .brand-mark {
        margin: 0 auto 18px;
        width: 46px;
        height: 46px;
        display: grid;
        place-items: center;
        border-radius: 50%;
        border: 2px dashed rgba(167, 139, 250, 0.7);
        color: var(--violet);
        font-size: 1.1rem;
      }

      h1 {
        margin: 0 0 10px;
        font-family: "Sora", Inter, sans-serif;
        font-size: 2.1rem;
        font-weight: 700;
        letter-spacing: -0.01em;
      }

      h1 .accent {
        background: linear-gradient(90deg, var(--violet), var(--pink));
        -webkit-background-clip: text;
        background-clip: text;
        color: transparent;
      }

      .subtitle {
        margin: 0 0 30px;
        color: var(--muted);
        font-size: 0.95rem;
        line-height: 1.55;
      }

      form {
        display: grid;
        gap: 20px;
        text-align: left;
      }

      label {
        display: grid;
        gap: 8px;
        color: var(--muted);
        font-size: 0.82rem;
        font-weight: 600;
      }

      input {
        width: 100%;
        min-height: 50px;
        border: 1.5px solid rgba(255, 255, 255, 0.16);
        border-radius: 14px;
        padding: 0 18px;
        font: inherit;
        color: var(--ink);
        background: rgba(255, 255, 255, 0.06);
        transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
      }

      input::placeholder { color: rgba(244, 242, 251, 0.4); }

      input:focus {
        outline: none;
        border-color: var(--violet);
        background: rgba(255, 255, 255, 0.1);
        box-shadow: 0 0 0 4px rgba(167, 139, 250, 0.2);
      }

      button {
        min-height: 50px;
        border: 0;
        border-radius: 14px;
        padding: 0 16px;
        font: inherit;
        font-weight: 700;
        color: #241c3d;
        background: linear-gradient(135deg, #ffffff, #efe9ff);
        box-shadow: 0 14px 30px -12px rgba(0, 0, 0, 0.55);
        cursor: pointer;
        margin-top: 4px;
        transition: transform 0.12s ease, box-shadow 0.12s ease, filter 0.12s ease;
      }

      button:hover { transform: translateY(-1px); filter: brightness(1.03); }
      button:active { transform: translateY(0); }

      .alert {
        margin: 0;
        padding: 12px 14px;
        border-radius: 12px;
        border: 1px solid rgba(251, 113, 133, 0.4);
        background: rgba(251, 113, 133, 0.12);
        color: #ffd7dd;
        font-size: 0.88rem;
      }

      .alert p { margin: 0; }

      .footnote {
        text-align: center;
        margin-top: 6px;
        color: var(--muted);
        font-size: 0.8rem;
      }
    </style>
  </head>
  <body>
    <div class="stars"></div>
    <div class="field-glow"></div>
    <div class="card">
      <div class="brand-mark">🎓</div>
      <h1>Welcome <span class="accent">back!</span></h1>
      <p class="subtitle">Sign in to manage students, courses, and enrollment status.</p>
      <form method="post" action="/login">
        ${errorPanel}
        <label>Username
          <input name="username" required autofocus placeholder="Enter your username" value="${escapeHtml(username)}" />
        </label>
        <label>Password
          <input type="password" name="password" required placeholder="Enter your password" />
        </label>
        <button type="submit">Log In</button>
        <p class="footnote">Authorized access only. All sign-ins are logged.</p>
      </form>
    </div>
  </body>
</html>`;
}
function layout({ students, errors = [], values = {}, notice = '' }) {
  const total = students.length;
  const active = students.filter((student) => student.status === 'Active').length;
  const courses = new Set(students.map((student) => student.course)).size;

  const rows = students
    .map((student, index) => {
      const course = courseColors(student.course);
      const status = statusStyle(student.status);
      return `
        <tr style="animation-delay:${Math.min(index, 8) * 35}ms">
          <td>
            <div class="student-cell">
              <span class="avatar" style="background:${avatarGradient(student.name)}">${escapeHtml(initials(student.name))}</span>
              <div>
                <strong>${escapeHtml(student.name)}</strong>
                <span>${escapeHtml(student.email)}</span>
              </div>
            </div>
          </td>
          <td><span class="chip" style="background:${course.bg}; color:${course.fg}">${escapeHtml(student.course)}</span></td>
          <td>${escapeHtml(student.year)}</td>
          <td><span class="badge" style="background:${status.bg}; color:${status.fg}"><i style="background:${status.dot}"></i>${escapeHtml(student.status)}</span></td>
          <td>
            <form method="post" action="/students/${encodeURIComponent(student.id)}/delete">
              <button class="icon-button" type="submit" title="Delete ${escapeHtml(student.name)}">🗑️ Delete</button>
            </form>
          </td>
        </tr>`;
    })
    .join('');

  const errorPanel = errors.length
    ? `<div class="alert">${errors.map((error) => `<p>${escapeHtml(error)}</p>`).join('')}</div>`
    : '';
  const noticePanel = notice ? `<div class="notice">✨ ${escapeHtml(notice)}</div>` : '';

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Student Management System</title>
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=Sora:wght@600;700;800&display=swap" rel="stylesheet" />
    <style>
      :root {
        color-scheme: dark;
        --ink: #f4f2fb;
        --muted: #b3aed6;
        --line: rgba(255, 255, 255, 0.14);
        --panel: rgba(255, 255, 255, 0.06);
        --soft: rgba(255, 255, 255, 0.04);
        --indigo: #8b7cf6;
        --indigo-dark: #6d5bd0;
        --violet: #a78bfa;
        --pink: #e9a8f2;
        --amber: #fbbf24;
        --emerald: #34d399;
        --sky: #38bdf8;
        --rose: #fb7185;
        --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.2);
        --shadow-md: 0 16px 34px -16px rgba(20, 10, 50, 0.6);
        --shadow-lg: 0 30px 70px -28px rgba(20, 10, 50, 0.75);
        --radius: 18px;
      }

      * { box-sizing: border-box; }

      body {
        margin: 0;
        min-height: 100vh;
        font-family: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: var(--ink);
        position: relative;
        background:
          linear-gradient(180deg, #100c22 0%, #201941 20%, #362a5f 40%, #4c3d74 60%, #6c5a8f 82%, #8571a3 100%);
        -webkit-font-smoothing: antialiased;
      }

      .stars {
        position: fixed;
        inset: 0;
        background-image:
          radial-gradient(1.4px 1.4px at 8% 12%, #fff, transparent),
          radial-gradient(1px 1px at 22% 28%, #fff, transparent),
          radial-gradient(1.2px 1.2px at 38% 8%, #fff, transparent),
          radial-gradient(1px 1px at 54% 22%, #fff, transparent),
          radial-gradient(1.6px 1.6px at 68% 6%, #fff, transparent),
          radial-gradient(1px 1px at 82% 18%, #fff, transparent),
          radial-gradient(1.2px 1.2px at 94% 30%, #fff, transparent),
          radial-gradient(1px 1px at 14% 42%, #fff, transparent),
          radial-gradient(1.4px 1.4px at 46% 38%, #fff, transparent),
          radial-gradient(1px 1px at 74% 44%, #fff, transparent);
        background-repeat: repeat;
        background-size: 340px 340px;
        opacity: 0.5;
        pointer-events: none;
      }

      .field-glow {
        position: fixed;
        bottom: -14%;
        left: 50%;
        transform: translateX(-50%);
        width: 140%;
        height: 45%;
        background:
          radial-gradient(60% 100% at 20% 100%, rgba(139, 124, 246, 0.28), transparent),
          radial-gradient(50% 100% at 80% 100%, rgba(233, 168, 242, 0.22), transparent),
          radial-gradient(70% 100% at 50% 100%, rgba(76, 61, 116, 0.4), transparent);
        filter: blur(30px);
        pointer-events: none;
      }

      @keyframes fadeUp {
        from { opacity: 0; transform: translateY(8px); }
        to { opacity: 1; transform: translateY(0); }
      }

      header {
        position: relative;
        z-index: 1;
        padding: 30px clamp(18px, 4vw, 48px);
        border-bottom: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.04);
        backdrop-filter: blur(20px) saturate(140%);
        -webkit-backdrop-filter: blur(20px) saturate(140%);
      }

      .topbar {
        max-width: 1240px;
        margin: 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 18px;
      }

      .brand {
        display: flex;
        align-items: center;
        gap: 14px;
      }

      .brand-mark {
        display: grid;
        place-items: center;
        width: 46px;
        height: 46px;
        flex-shrink: 0;
        border-radius: 50%;
        border: 2px dashed rgba(167, 139, 250, 0.7);
        color: var(--violet);
        font-size: 1.2rem;
      }

      .brand strong {
        display: block;
        font-family: "Sora", Inter, sans-serif;
        font-size: clamp(1.3rem, 2.6vw, 1.85rem);
        letter-spacing: -0.01em;
        font-weight: 700;
        background: linear-gradient(90deg, #fff, var(--pink));
        -webkit-background-clip: text;
        background-clip: text;
        color: transparent;
      }

      .brand span {
        display: block;
        margin-top: 3px;
        color: var(--muted);
        font-size: 0.92rem;
      }

      .health {
        display: flex;
        align-items: center;
        gap: 8px;
        border: 1px solid var(--line);
        background: rgba(255, 255, 255, 0.06);
        backdrop-filter: blur(6px);
        border-radius: 999px;
        padding: 9px 16px;
        color: var(--ink);
        font-size: 0.86rem;
        font-weight: 600;
      }

      .health-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #4ade80;
        box-shadow: 0 0 0 4px rgba(74, 222, 128, 0.3);
        animation: pulse 2s ease-in-out infinite;
      }

      @keyframes pulse {
        0%, 100% { box-shadow: 0 0 0 4px rgba(74, 222, 128, 0.3); }
        50% { box-shadow: 0 0 0 7px rgba(74, 222, 128, 0.12); }
      }

      main {
        position: relative;
        z-index: 1;
        max-width: 1240px;
        margin: 0 auto;
        padding: 32px clamp(18px, 4vw, 48px) 56px;
      }

      .stats {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 16px;
        margin-bottom: 22px;
      }

      .stat, .form-panel, .table-panel {
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: var(--radius);
        box-shadow: var(--shadow-sm);
        backdrop-filter: blur(22px) saturate(140%);
        -webkit-backdrop-filter: blur(22px) saturate(140%);
        transition: box-shadow 0.2s ease, transform 0.2s ease, background 0.2s ease;
        animation: fadeUp 0.4s ease both;
      }

      .stat {
        padding: 22px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        position: relative;
        overflow: hidden;
        border-top: 3px solid transparent;
      }

      .stat.c-indigo { border-top-color: var(--indigo); }
      .stat.c-emerald { border-top-color: var(--emerald); }
      .stat.c-pink { border-top-color: var(--pink); }

      .stat:hover {
        box-shadow: var(--shadow-md);
        transform: translateY(-3px);
        background: rgba(255, 255, 255, 0.09);
      }

      .stat span {
        color: var(--muted);
        font-size: 0.84rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .stat strong {
        display: block;
        margin-top: 6px;
        font-family: "Sora", Inter, sans-serif;
        font-size: 2.15rem;
        color: var(--ink);
      }

      .stat-icon {
        width: 46px;
        height: 46px;
        flex-shrink: 0;
        border-radius: 12px;
        display: grid;
        place-items: center;
        font-size: 1.25rem;
      }

      .stat.c-indigo .stat-icon { background: linear-gradient(135deg, rgba(139, 124, 246, 0.28), rgba(167, 139, 250, 0.14)); }
      .stat.c-emerald .stat-icon { background: linear-gradient(135deg, rgba(52, 211, 153, 0.28), rgba(56, 189, 248, 0.14)); }
      .stat.c-pink .stat-icon { background: linear-gradient(135deg, rgba(233, 168, 242, 0.28), rgba(251, 191, 36, 0.14)); }

      .grid {
        display: grid;
        grid-template-columns: 380px minmax(0, 1fr);
        gap: 18px;
        align-items: start;
      }

      .form-panel, .table-panel {
        overflow: hidden;
      }

      .panel-title {
        padding: 18px 22px;
        border-bottom: 1px solid var(--line);
        background: var(--soft);
        font-family: "Sora", Inter, sans-serif;
        font-weight: 700;
        font-size: 1.02rem;
        color: var(--ink);
        display: flex;
        align-items: center;
        gap: 9px;
      }

      form.create {
        padding: 22px;
        display: grid;
        gap: 15px;
      }

      label {
        display: grid;
        gap: 7px;
        color: var(--muted);
        font-size: 0.86rem;
        font-weight: 600;
      }

      input, select {
        width: 100%;
        min-height: 44px;
        border: 1.5px solid var(--line);
        border-radius: 11px;
        padding: 0 13px;
        font: inherit;
        color: var(--ink);
        background: rgba(255, 255, 255, 0.06);
        transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
      }

      input::placeholder { color: rgba(244, 242, 251, 0.4); }

      select option {
        color: #1a1330;
      }

      input:focus, select:focus {
        outline: none;
        border-color: var(--violet);
        background: rgba(255, 255, 255, 0.1);
        box-shadow: 0 0 0 3px rgba(167, 139, 250, 0.2);
      }

      button {
        min-height: 44px;
        border: 0;
        border-radius: 11px;
        padding: 0 16px;
        font: inherit;
        font-weight: 700;
        color: #241c3d;
        background: linear-gradient(135deg, #ffffff, #efe9ff);
        box-shadow: 0 10px 24px -10px rgba(0, 0, 0, 0.5);
        cursor: pointer;
        transition: transform 0.12s ease, box-shadow 0.12s ease, filter 0.12s ease;
      }

      button:hover {
        transform: translateY(-1px);
        filter: brightness(1.03);
      }

      button:active {
        transform: translateY(0);
      }

      .icon-button {
        min-height: 34px;
        color: #fff;
        background: linear-gradient(135deg, var(--rose), #c0325c);
        box-shadow: 0 4px 10px -3px rgba(251, 113, 133, 0.5);
        font-size: 0.84rem;
        font-weight: 700;
      }

      .alert, .notice {
        margin: 0 22px 16px;
        padding: 12px 14px;
        border-radius: 12px;
        font-size: 0.9rem;
      }

      .alert {
        border: 1px solid rgba(251, 113, 133, 0.4);
        background: rgba(251, 113, 133, 0.12);
        color: #ffd7dd;
      }

      .alert p {
        margin: 0 0 6px;
      }

      .alert p:last-child {
        margin-bottom: 0;
      }

      .notice {
        border: 1px solid rgba(52, 211, 153, 0.4);
        background: rgba(52, 211, 153, 0.14);
        color: #b6f5d8;
        font-weight: 600;
      }

      .table-wrap {
        width: 100%;
        overflow-x: auto;
      }

      table {
        width: 100%;
        border-collapse: collapse;
        min-width: 760px;
      }

      th, td {
        padding: 15px 22px;
        border-bottom: 1px solid var(--line);
        text-align: left;
        vertical-align: middle;
      }

      th {
        color: var(--muted);
        background: var(--soft);
        font-size: 0.78rem;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: 0.05em;
      }

      tbody tr {
        transition: background 0.12s ease;
        animation: fadeUp 0.35s ease both;
      }

      tbody tr:hover {
        background: rgba(255, 255, 255, 0.05);
      }

      tbody tr:last-child td {
        border-bottom: none;
      }

      .student-cell {
        display: flex;
        align-items: center;
        gap: 12px;
      }

      .avatar {
        width: 38px;
        height: 38px;
        flex-shrink: 0;
        border-radius: 11px;
        display: grid;
        place-items: center;
        color: #fff;
        font-family: "Sora", Inter, sans-serif;
        font-weight: 700;
        font-size: 0.82rem;
        box-shadow: 0 4px 10px -4px rgba(0, 0, 0, 0.5);
      }

      td strong {
        font-weight: 700;
      }

      td span {
        display: block;
        margin-top: 3px;
        color: var(--muted);
        font-size: 0.86rem;
      }

      .chip {
        display: inline-block;
        padding: 5px 11px;
        border-radius: 999px;
        font-weight: 700;
        font-size: 0.78rem;
        letter-spacing: 0.01em;
      }

      .badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        margin: 0;
        padding: 5px 11px;
        border-radius: 999px;
        font-weight: 700;
        font-size: 0.78rem;
        letter-spacing: 0.02em;
      }

      .badge i {
        width: 7px;
        height: 7px;
        border-radius: 50%;
        display: inline-block;
      }

      footer {
        position: relative;
        z-index: 1;
        max-width: 1240px;
        margin: 0 auto;
        padding: 0 clamp(18px, 4vw, 48px) 40px;
        color: var(--muted);
        font-size: 0.84rem;
        text-align: center;
      }

      @media (max-width: 860px) {
        .stats, .grid {
          grid-template-columns: 1fr;
        }

        .topbar {
          align-items: flex-start;
          flex-direction: column;
        }
      }
    </style>
  </head>
  <body>
    <div class="stars"></div>
    <div class="field-glow"></div>
    <header>
      <div class="topbar">
        <div class="brand">
          <div class="brand-mark">🎓</div>
          <div>
            <strong>Student Management System</strong>
            <span>Manage students, courses, years, and enrollment status.</span>
          </div>
        </div>
        <div style="display:flex; align-items:center; gap:12px;">
          <div class="health"><span class="health-dot"></span> System status: Operational</div>
          <form method="post" action="/logout">
            <button type="submit" style="background:rgba(255,255,255,0.1); color:#f4f2fb; box-shadow:none; border:1px solid var(--line);">Log Out</button>
          </form>
        </div>
      </div>
    </header>
    <main>
      <section class="stats" aria-label="Student summary">
        <div class="stat c-indigo"><div><span>Total Students</span><strong>${total}</strong></div><div class="stat-icon">🎓</div></div>
        <div class="stat c-emerald"><div><span>Active Students</span><strong>${active}</strong></div><div class="stat-icon">✅</div></div>
        <div class="stat c-pink"><div><span>Courses</span><strong>${courses}</strong></div><div class="stat-icon">📚</div></div>
      </section>

      <section class="grid">
        <aside class="form-panel">
          <div class="panel-title">➕ Add Student</div>
          ${noticePanel}
          ${errorPanel}
          <form class="create" method="post" action="/students">
            <label>Name
              <input name="name" required minlength="2" value="${escapeHtml(values.name || '')}" />
            </label>
            <label>Email
              <input type="email" name="email" required value="${escapeHtml(values.email || '')}" />
            </label>
            <label>Course
              <input name="course" required minlength="2" value="${escapeHtml(values.course || '')}" />
            </label>
            <label>Year
              <select name="year" required>
                ${['1st Year', '2nd Year', '3rd Year', '4th Year']
                  .map((year) => `<option ${values.year === year ? 'selected' : ''}>${year}</option>`)
                  .join('')}
              </select>
            </label>
            <label>Status
              <select name="status" required>
                ${['Active', 'On Hold', 'Graduated']
                  .map((status) => `<option ${values.status === status ? 'selected' : ''}>${status}</option>`)
                  .join('')}
              </select>
            </label>
            <button type="submit">Save Student</button>
          </form>
        </aside>

        <section class="table-panel">
          <div class="panel-title">🗂️ Student Records</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Course</th>
                  <th>Year</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                ${rows || '<tr><td colspan="5" style="text-align:center; color:var(--muted); padding:36px 22px;">🌱 No students yet &mdash; add your first one to get started.</td></tr>'}
              </tbody>
            </table>
          </div>
        </section>
      </section>
    </main>
    <footer>Student Management System &middot; Developed by Sahil</footer>
  </body>
</html>`;
}

function jsonResponse(res, status, payload) {
  send(res, status, JSON.stringify(payload, null, 2), 'application/json; charset=utf-8');
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  // /health stays public and unauthenticated so it keeps working for
  // load balancer / systemd / uptime checks.
  if (req.method === 'GET' && url.pathname === '/health') {
    return jsonResponse(res, 200, { status: 'ok', service: 'student-management-system' });
  }

  if (req.method === 'GET' && url.pathname === '/login') {
    if (getSession(req)) return redirect(res, '/');
    return send(res, 200, loginPage());
  }

  if (req.method === 'POST' && url.pathname === '/login') {
    const ip = clientIp(req);
    const form = await parseBody(req);
    const username = String(form.get('username') || '').trim();
    const password = String(form.get('password') || '');

    if (isLockedOut(ip)) {
      return send(res, 429, loginPage({ error: 'Too many attempts. Try again in a few minutes.', username }));
    }

    const usernameOk = username.length > 0 && username === authUsername;
    const passwordOk = password.length > 0 && verifyPassword(password, authPasswordHash);

    if (!usernameOk || !passwordOk) {
      recordFailedLogin(ip);
      return send(res, 401, loginPage({ error: 'Invalid username or password.', username }));
    }

    clearFailedLogins(ip);
    const sessionId = createSession(username);
    return redirect(res, '/', { 'Set-Cookie': sessionCookieHeader(sessionId, SESSION_TTL_MS / 1000) });
  }

  if (req.method === 'POST' && url.pathname === '/logout') {
    destroySession(req);
    return redirect(res, '/login', { 'Set-Cookie': sessionCookieHeader('', 0) });
  }

  // Everything below this line requires an authenticated session.
  const session = getSession(req);
  if (!session) {
    if (url.pathname.startsWith('/api/')) {
      return jsonResponse(res, 401, { error: 'Authentication required' });
    }
    return redirect(res, '/login');
  }

  if (req.method === 'GET' && url.pathname === '/api/students') {
    return jsonResponse(res, 200, readStudents());
  }

  if (req.method === 'GET' && url.pathname === '/') {
    const students = readStudents();
    return send(res, 200, layout({ students, notice: url.searchParams.get('notice') || '' }));
  }

  if (req.method === 'POST' && url.pathname === '/students') {
    const form = await parseBody(req);
    const { student, errors } = validateStudent(form);
    const students = readStudents();

    if (students.some((existing) => existing.email === student.email)) {
      errors.push('A student with this email already exists.');
    }

    if (errors.length) {
      return send(res, 400, layout({ students, errors, values: student }));
    }

    students.push({ id: `stu-${crypto.randomUUID()}`, ...student });
    writeStudents(students);
    return redirect(res, '/?notice=Student%20added%20successfully');
  }

  const deleteMatch = url.pathname.match(/^\/students\/([^/]+)\/delete$/);
  if (req.method === 'POST' && deleteMatch) {
    const id = decodeURIComponent(deleteMatch[1]);
    const students = readStudents().filter((student) => student.id !== id);
    writeStudents(students);
    return redirect(res, '/?notice=Student%20deleted%20successfully');
  }

  return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((error) => {
    console.error(error);
    send(res, 500, 'Internal server error', 'text/plain; charset=utf-8');
  });
});

if (require.main === module) {
  server.listen(port, () => {
    console.log(`Student Management System running on http://localhost:${port}`);
  });
}

module.exports = { server, validateStudent, escapeHtml, hashPassword, verifyPassword };

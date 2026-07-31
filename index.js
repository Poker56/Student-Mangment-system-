const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const port = Number(process.env.PORT || 3000);
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
const dataFile = path.join(dataDir, 'students.json');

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

function send(res, status, body, type = 'text/html; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(body);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location });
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

function layout({ students, errors = [], values = {}, notice = '' }) {
  const total = students.length;
  const active = students.filter((student) => student.status === 'Active').length;
  const courses = new Set(students.map((student) => student.course)).size;

  const rows = students
    .map(
      (student) => `
        <tr>
          <td><strong>${escapeHtml(student.name)}</strong><span>${escapeHtml(student.email)}</span></td>
          <td>${escapeHtml(student.course)}</td>
          <td>${escapeHtml(student.year)}</td>
          <td><span class="badge ${student.status === 'Active' ? 'active' : ''}">${escapeHtml(student.status)}</span></td>
          <td>
            <form method="post" action="/students/${encodeURIComponent(student.id)}/delete">
              <button class="icon-button" type="submit" title="Delete ${escapeHtml(student.name)}">Delete</button>
            </form>
          </td>
        </tr>`,
    )
    .join('');

  const errorPanel = errors.length
    ? `<div class="alert">${errors.map((error) => `<p>${escapeHtml(error)}</p>`).join('')}</div>`
    : '';
  const noticePanel = notice ? `<div class="notice">${escapeHtml(notice)}</div>` : '';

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
        color-scheme: light;
        --ink: #0f172a;
        --muted: #64748b;
        --line: #e2e8f0;
        --panel: #ffffff;
        --soft: #f8fafc;
        --navy-1: #0b2a4a;
        --navy-2: #163d59;
        --teal: #0f9c8f;
        --teal-dark: #0b7d72;
        --amber: #d99a21;
        --red: #dc4747;
        --red-dark: #b93333;
        --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.06);
        --shadow-md: 0 8px 24px -8px rgba(15, 23, 42, 0.16);
        --shadow-lg: 0 20px 44px -20px rgba(11, 42, 74, 0.35);
        --radius: 14px;
      }

      * { box-sizing: border-box; }

      body {
        margin: 0;
        font-family: "Inter", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        color: var(--ink);
        background:
          radial-gradient(1100px 480px at 12% -10%, rgba(15, 156, 143, 0.08), transparent),
          radial-gradient(900px 420px at 100% 0%, rgba(11, 42, 74, 0.06), transparent),
          #f1f5f9;
        -webkit-font-smoothing: antialiased;
      }

      header {
        background: linear-gradient(120deg, var(--navy-1) 0%, var(--navy-2) 55%, #0e4a63 100%);
        color: #fff;
        padding: 30px clamp(18px, 4vw, 48px);
        box-shadow: var(--shadow-lg);
        position: relative;
        overflow: hidden;
      }

      header::after {
        content: "";
        position: absolute;
        inset: 0;
        background: radial-gradient(600px 220px at 85% -40%, rgba(15, 156, 143, 0.35), transparent);
        pointer-events: none;
      }

      .topbar {
        max-width: 1200px;
        margin: 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 18px;
        position: relative;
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
        border-radius: 12px;
        background: linear-gradient(135deg, var(--teal), #0c6f65);
        box-shadow: 0 6px 16px -4px rgba(15, 156, 143, 0.55);
        font-family: "Sora", Inter, sans-serif;
        font-weight: 800;
        font-size: 1.15rem;
        color: #fff;
      }

      .brand strong {
        display: block;
        font-family: "Sora", Inter, sans-serif;
        font-size: clamp(1.3rem, 2.6vw, 1.85rem);
        letter-spacing: -0.01em;
        font-weight: 700;
      }

      .brand span {
        display: block;
        margin-top: 3px;
        color: rgba(255, 255, 255, 0.72);
        font-size: 0.92rem;
      }

      .health {
        display: flex;
        align-items: center;
        gap: 8px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        background: rgba(255, 255, 255, 0.08);
        backdrop-filter: blur(6px);
        border-radius: 999px;
        padding: 9px 16px;
        color: rgba(255, 255, 255, 0.92);
        font-size: 0.86rem;
        font-weight: 600;
      }

      .health-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #34d399;
        box-shadow: 0 0 0 4px rgba(52, 211, 153, 0.25);
      }

      main {
        max-width: 1200px;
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
        transition: box-shadow 0.2s ease, transform 0.2s ease;
      }

      .stat {
        padding: 20px 22px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
      }

      .stat:hover {
        box-shadow: var(--shadow-md);
        transform: translateY(-2px);
      }

      .stat span {
        color: var(--muted);
        font-size: 0.86rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .stat strong {
        display: block;
        margin-top: 6px;
        font-family: "Sora", Inter, sans-serif;
        font-size: 2.1rem;
        color: var(--navy-1);
      }

      .stat-icon {
        width: 42px;
        height: 42px;
        flex-shrink: 0;
        border-radius: 10px;
        display: grid;
        place-items: center;
        font-size: 1.15rem;
        background: linear-gradient(135deg, rgba(15, 156, 143, 0.14), rgba(15, 156, 143, 0.05));
      }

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
        color: var(--navy-1);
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
        border-radius: 9px;
        padding: 0 13px;
        font: inherit;
        color: var(--ink);
        background: #fff;
        transition: border-color 0.15s ease, box-shadow 0.15s ease;
      }

      input:focus, select:focus {
        outline: none;
        border-color: var(--teal);
        box-shadow: 0 0 0 3px rgba(15, 156, 143, 0.15);
      }

      button {
        min-height: 44px;
        border: 0;
        border-radius: 9px;
        padding: 0 16px;
        font: inherit;
        font-weight: 700;
        color: #fff;
        background: linear-gradient(135deg, var(--teal), var(--teal-dark));
        box-shadow: 0 6px 14px -4px rgba(15, 156, 143, 0.5);
        cursor: pointer;
        transition: transform 0.12s ease, box-shadow 0.12s ease, filter 0.12s ease;
      }

      button:hover {
        transform: translateY(-1px);
        filter: brightness(1.04);
      }

      button:active {
        transform: translateY(0);
      }

      .icon-button {
        min-height: 34px;
        color: #fff;
        background: linear-gradient(135deg, var(--red), var(--red-dark));
        box-shadow: 0 4px 10px -3px rgba(220, 71, 71, 0.5);
        font-size: 0.84rem;
        font-weight: 700;
      }

      .alert, .notice {
        margin: 0 22px 16px;
        padding: 12px 14px;
        border-radius: 10px;
        font-size: 0.9rem;
      }

      .alert {
        border: 1px solid #f3c2c2;
        background: #fff1f1;
        color: #8a2b2b;
      }

      .alert p {
        margin: 0 0 6px;
      }

      .alert p:last-child {
        margin-bottom: 0;
      }

      .notice {
        border: 1px solid #b8dbc9;
        background: #eefaf4;
        color: #0c5b41;
        font-weight: 600;
      }

      .table-wrap {
        width: 100%;
        overflow-x: auto;
      }

      table {
        width: 100%;
        border-collapse: collapse;
        min-width: 720px;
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
      }

      tbody tr:hover {
        background: rgba(15, 156, 143, 0.04);
      }

      tbody tr:last-child td {
        border-bottom: none;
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

      .badge {
        display: inline-block;
        margin: 0;
        padding: 5px 11px;
        border-radius: 999px;
        color: #8a5a06;
        background: #fff3d6;
        font-weight: 700;
        font-size: 0.78rem;
        letter-spacing: 0.02em;
      }

      .badge.active {
        color: #0e5944;
        background: #ddf6eb;
      }

      footer {
        max-width: 1200px;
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
    <header>
      <div class="topbar">
        <div class="brand">
          <div class="brand-mark">SM</div>
          <div>
            <strong>Student Management System</strong>
            <span>Manage students, courses, years, and enrollment status.</span>
          </div>
        </div>
        <div class="health"><span class="health-dot"></span> System status: Operational</div>
      </div>
    </header>
    <main>
      <section class="stats" aria-label="Student summary">
        <div class="stat"><div><span>Total Students</span><strong>${total}</strong></div><div class="stat-icon">🎓</div></div>
        <div class="stat"><div><span>Active Students</span><strong>${active}</strong></div><div class="stat-icon">✅</div></div>
        <div class="stat"><div><span>Courses</span><strong>${courses}</strong></div><div class="stat-icon">📚</div></div>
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
                ${rows || '<tr><td colspan="5">No students yet.</td></tr>'}
              </tbody>
            </table>
          </div>
        </section>
      </section>
    </main>
    <footer>Student Management System &middot; Built with Node.js, secured and deployed via GitHub Actions</footer>
  </body>
</html>`;
}

function jsonResponse(res, status, payload) {
  send(res, status, JSON.stringify(payload, null, 2), 'application/json; charset=utf-8');
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return jsonResponse(res, 200, { status: 'ok', service: 'student-management-system' });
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

module.exports = { server, validateStudent, escapeHtml };

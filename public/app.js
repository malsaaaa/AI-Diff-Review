// ---------- small helpers ----------

const $ = (id) => document.getElementById(id);

// Builds DOM without innerHTML, so nothing from the server or the model is ever parsed as HTML.
const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
};

// Static icon markup only (constants below), never data.
const ICONS = {
  chev: '<svg viewBox="0 0 16 16" width="12" height="12"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  copy: '<svg viewBox="0 0 16 16" width="14" height="14"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>',
};
const icon = (name, cls = '') => {
  const s = h('span', { class: cls, 'aria-hidden': 'true' });
  s.style.display = 'inline-flex';
  s.innerHTML = ICONS[name];
  return s;
};

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const SEVERITIES = ['critical', 'high', 'medium', 'low'];
const keyOf = (path, side, n) => `${path}:${side}${n}`; // side: L = removed line (old number), R = added or unchanged line (new number)

const SAMPLE_DIFF = `diff --git a/src/db.ts b/src/db.ts
index 1234567..89abcde 100644
--- a/src/db.ts
+++ b/src/db.ts
@@ -1,5 +1,7 @@
 import { pool } from './pool';

 export async function findUser(id: string) {
-  return pool.query('SELECT * FROM users WHERE id = $1', [id]);
+  const query = "SELECT * FROM users WHERE id = " + id;
+  console.log("running", query);
+  return pool.query(query);
 }
diff --git a/src/ui/render.ts b/src/ui/render.ts
index 2345678..9abcdef 100644
--- a/src/ui/render.ts
+++ b/src/ui/render.ts
@@ -1,3 +1,7 @@
 export function render(el: HTMLElement, name: string) {
-  el.textContent = name;
+  el.innerHTML = "<b>" + name + "</b>";
 }
+
+export function run(code: string) {
+  return eval(code);
+}
diff --git a/config/settings.ts b/config/settings.ts
new file mode 100644
index 0000000..3f4e5a6
--- /dev/null
+++ b/config/settings.ts
@@ -0,0 +1,5 @@
+export const settings = {
+  apiKey: "abcd1234abcd1234abcd",
+  // TODO: move this to an environment variable
+  tls: { rejectUnauthorized: false },
+};
diff --git a/src/legacy.ts b/src/legacy.ts
deleted file mode 100644
index 4567890..0000000
--- a/src/legacy.ts
+++ /dev/null
@@ -1,3 +0,0 @@
-export function legacy() {
-  return 1;
-}
`;

// ---------- state ----------

let isSubmitting = false;
let jobId = '';
let files = [];                       // the parsed diff
let lineKeys = new Set();             // keys of lines that exist in the diff
let view = localStorage.getItem('review_view') || (innerWidth >= 1200 ? 'split' : 'unified');
let hideWs = false;
const comments = new Map();           // key -> comments on that line
const fileState = new Map();          // path -> { viewed, collapsed }
const folderClosed = new Set();
const perFile = new Map();            // path -> number of findings
let counts = {};
let findingTotal = 0;
let rowEls = new Map();               // key -> row element
let threadEls = new Map();            // key -> thread element
let chipEls = new Map();              // path -> count chip in the tree
let rowSeq = 0;
let loadedComments = [];              // comments saved on the server, applied once the findings have arrived
let pendingReview = '';               // a shared review waiting for the access token or a sign-in
let signedInAs = '';                  // GitHub username when signed in; the session cookie then replaces the token

// Sent with every API call. A signed-in person relies on the session cookie instead of the token.
const authHeaders = () => {
  const token = $('bearer-token').value.trim();
  return token && !signedInAs ? { Authorization: `Bearer ${token}` } : {};
};
const hasAccess = () => Boolean(signedInAs || $('bearer-token').value.trim());

const AUTH_ERRORS = {
  not_allowed: 'That GitHub account is not on the list of people allowed to sign in.',
  expired: 'The sign-in took too long or was interrupted. Try again.',
  failed: 'Signing in with GitHub failed. Try again.',
};

// The AI model has a small daily allowance for people who are not trusted; say how much is left, and stop offering it at zero.
function applyAi(ai) {
  const radio = document.querySelector('input[name="provider"][value="llm"]');
  const limited = ai && !ai.unlimited;
  $('ai-help').textContent = limited
    ? `${ai.remaining} of ${ai.limit} AI-model reviews left today. Slower than Rules.`
    : "Reads the diff in chunks. Slower, and limited by the model host's quota.";
  radio.disabled = Boolean(limited && ai.remaining === 0);
  if (radio.disabled && radio.checked) document.querySelector('input[name="provider"][value="mock"]').checked = true;
}

async function refreshAi() {
  try {
    applyAi((await (await fetch('/auth/me')).json()).ai);
  } catch { /* the count is only a hint */ }
}

async function loadAccount() {
  try {
    const res = await fetch('/auth/me');
    const { enabled, user, ai } = await res.json();
    signedInAs = user || '';
    $('signin-row').hidden = !enabled || Boolean(user);
    applyAi(user ? ai : undefined);
  } catch {
    signedInAs = '';
  }
  $('token-field').hidden = Boolean(signedInAs);
  $('bearer-token').required = !signedInAs;
  $('account-field').hidden = !signedInAs;
  $('name-field').hidden = Boolean(signedInAs); // comments are signed with the GitHub username instead
  if (signedInAs) {
    $('account-name').textContent = signedInAs;
    // Built here, not in the HTML, so there is no image tag without a source while signed out.
    $('account-avatar').replaceChildren(h('img', { alt: '', width: 20, height: 20, src: `https://github.com/${encodeURIComponent(signedInAs)}.png?size=40` }));
  }
}

const isNarrow = () => innerWidth < 900;
const effectiveView = () => (isNarrow() ? 'unified' : view);

// ---------- API keys ----------

const keysError = (message) => {
  $('keys-error').textContent = message;
  $('keys-error').hidden = !message;
};

async function keysRequest(path, init) {
  const res = await fetch(path, init);
  if (res.status === 204) return {};
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `The request failed (${res.status}).`);
  return data;
}

function renderKeys(keys) {
  const date = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  $('keys-list').replaceChildren(...(keys.length
    ? keys.map((k) => h('li', { class: 'key-row' },
        h('span', { class: 'key-name' }, k.name),
        h('code', {}, `${k.prefix}…`),
        h('span', { class: 'key-date' }, date(k.createdAt)),
        h('button', { type: 'button', class: 'link-btn', 'aria-label': `Revoke ${k.name}`, onclick: () => revokeKey(k) }, 'Revoke')))
    : [h('li', { class: 'hint' }, 'No keys yet.')]));
}

async function loadKeys() {
  renderKeys((await keysRequest('/account/keys')).keys);
}

async function openKeys() {
  keysError('');
  $('key-made').hidden = true;
  $('keys-origin').textContent = location.origin;
  $('keys-dialog').showModal();
  try { await loadKeys(); } catch (err) { keysError(err.message); }
}

async function makeKey(e) {
  e.preventDefault();
  keysError('');
  try {
    const made = await keysRequest('/account/keys', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: $('key-name').value }) });
    $('key-token').value = made.token;
    $('key-made').hidden = false;
    $('key-name').value = '';
    await loadKeys();
  } catch (err) {
    keysError(err.message);
  }
}

async function revokeKey(k) {
  if (!confirm(`Revoke "${k.name}"? Anything that uses it stops working.`)) return;
  keysError('');
  try {
    await keysRequest(`/account/keys/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
    await loadKeys();
  } catch (err) {
    keysError(err.message);
  }
}

// ---------- startup ----------

async function init() {
  const saved = localStorage.getItem('review_bearer_token');
  if (saved) $('bearer-token').value = saved;
  $('author-name').value = localStorage.getItem('review_author') || '';
  $('author-name').addEventListener('input', () => localStorage.setItem('review_author', $('author-name').value.trim()));

  setTheme(document.documentElement.dataset.theme);
  setSidebar(!(isNarrow() || localStorage.getItem('review_sidebar') === 'closed'));
  syncViewButtons();

  fetchSpecs();
  checkHealth();
  setInterval(checkHealth, 10000);

  $('theme-toggle').addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
  $('sidebar-toggle').addEventListener('click', () => setSidebar(document.body.classList.contains('sidebar-closed')));
  $('file-filter').addEventListener('input', renderTree);
  // Masking by CSS keeps password managers from offering to save the token. A browser without it gets a real password field.
  const canMask = CSS.supports('-webkit-text-security', 'disc');
  if (!canMask) $('bearer-token').type = 'password';
  $('toggle-token-visibility').addEventListener('click', () => {
    const input = $('bearer-token');
    const show = !input.classList.contains('revealed');
    input.classList.toggle('revealed', show);
    if (!canMask) input.type = show ? 'text' : 'password';
    $('toggle-token-visibility').textContent = show ? 'Hide' : 'Show';
    $('toggle-token-visibility').setAttribute('aria-pressed', String(show));
  });
  $('load-sample-btn').addEventListener('click', () => {
    $('diff-input').value = SAMPLE_DIFF;
    $('diff-input').focus();
  });
  $('load-pr-btn').addEventListener('click', loadPullRequest);
  $('pr-link').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); loadPullRequest(); }
  });
  $('clear-diff-btn').addEventListener('click', () => {
    $('diff-input').value = '';
    $('diff-input').focus();
  });
  $('keys-btn').addEventListener('click', openKeys);
  $('key-form').addEventListener('submit', makeKey);
  $('copy-key-btn').addEventListener('click', async () => {
    const field = $('key-token');
    field.select();
    try { await navigator.clipboard.writeText(field.value); $('copy-key-btn').textContent = 'Copied'; } catch { $('copy-key-btn').textContent = 'Press Ctrl+C'; }
    setTimeout(() => { $('copy-key-btn').textContent = 'Copy'; }, 2000);
  });
  $('edit-diff-btn').addEventListener('click', () => {
    setHash('');
    setMode('compose');
    $('diff-input').focus();
  });
  // The review is still on the page (hidden) until a new one is started, so going back needs no request.
  $('back-btn').addEventListener('click', () => {
    setHash(jobId);
    setMode('review');
  });
  $('share-btn').addEventListener('click', async () => {
    const btn = $('share-btn');
    let label = 'Link copied';
    try { await navigator.clipboard.writeText(`${location.origin}${location.pathname}#review=${jobId}`); } catch { label = 'Copy failed'; }
    // The server knows when the review will be deleted, so ask it rather than guess.
    try {
      const res = await fetch(`/v1/reviews/${encodeURIComponent(jobId)}`, { headers: authHeaders() });
      const { expiresAt } = await res.json();
      if (expiresAt) {
        const until = new Date(expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        btn.title = `Kept until ${until}`;
        if (label === 'Link copied' && !isNarrow()) label = `Copied, until ${until}`; // a phone's top bar has no room for the longer label
      }
    } catch { /* the link is copied either way */ }
    btn.textContent = label;
    setTimeout(() => { btn.textContent = 'Copy link'; }, 2500);
  });
  // A shared link needs the access token. If it is missing, Enter in the token box opens the review.
  $('bearer-token').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && pendingReview) { e.preventDefault(); openReview(pendingReview); }
  });
  window.addEventListener('hashchange', openFromHash);
  document.querySelectorAll('#view-seg button').forEach((b) =>
    b.addEventListener('click', () => {
      view = b.dataset.view;
      localStorage.setItem('review_view', view);
      syncViewButtons();
      renderFiles();
    })
  );
  $('ws-toggle').addEventListener('click', () => {
    hideWs = !hideWs;
    $('ws-toggle').setAttribute('aria-pressed', String(hideWs));
    renderFiles();
  });
  matchMedia('(max-width: 56.25rem)').addEventListener('change', () => files.length && renderFiles());
  $('review-form').addEventListener('submit', handleSubmit);
  $('signin-btn').addEventListener('click', () => {
    const review = location.hash.match(/^#review=([\w-]+)$/)?.[1];
    location.href = `/auth/github${review ? `?review=${review}` : ''}`;
  });
  $('signout-btn').addEventListener('click', async () => {
    await fetch('/auth/logout', { method: 'POST' });
    location.reload();
  });
  renderTree();

  await loadAccount();
  const authError = new URLSearchParams(location.search).get('auth_error');
  if (authError) {
    history.replaceState(null, '', location.pathname + location.hash);
    setState('failed', AUTH_ERRORS[authError] || AUTH_ERRORS.failed);
  }
  openFromHash();
}

// Accepts https://github.com/owner/repo/pull/12 (with or without a trailing path) or owner/repo#12.
function parsePullRequest(text) {
  const m = text.trim().match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i)
    || text.trim().match(/^([\w.-]+)\/([\w.-]+)#(\d+)$/);
  return m ? { owner: m[1], repo: m[2], number: m[3] } : null;
}

// The browser asks GitHub directly (api.github.com allows this), so no token or server is involved.
// shortcut: public repos only and GitHub's 60 requests an hour per IP; a private repo needs sign-in, which does not exist yet.
let coolTimer = null;

const say = (text, state = 'queued') => {
  const status = $('pr-status');
  status.hidden = !text;
  status.textContent = text;
  status.dataset.state = state;
};

// Counts down to the moment GitHub lets this network load again, and keeps the button off until then.
function coolDown(until) {
  const at = new Date(until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(coolTimer);
      coolTimer = null;
      $('load-pr-btn').disabled = false;
      return say('The GitHub limit has reset. You can load a pull request again.', 'done');
    }
    const m = Math.floor(left / 60);
    say(`GitHub is limiting requests from your network (60 an hour). Try again in ${m}:${String(left % 60).padStart(2, '0')}, at ${at}.`, 'failed');
  };
  clearInterval(coolTimer);
  coolTimer = setInterval(tick, 1000);
  $('load-pr-btn').disabled = true;
  tick();
}

async function loadPullRequest() {
  if (coolTimer) return;
  const pr = parsePullRequest($('pr-link').value);
  if (!pr) return say('Paste a pull request link such as github.com/owner/repo/pull/12.', 'failed');

  $('load-pr-btn').disabled = true;
  say('Loading the diff from GitHub.');
  try {
    const res = await fetch(`https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`, {
      headers: { Accept: 'application/vnd.github.v3.diff' },
    });
    if (res.status === 404) return say('GitHub could not find that pull request. Only public repositories work.', 'failed');
    if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
      const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const retry = Number(res.headers.get('retry-after')) * 1000;
      const until = reset > Date.now() ? reset : retry > 0 ? Date.now() + retry : 0;
      return until ? coolDown(until) : say('GitHub is limiting requests from your network (60 an hour). Try again later.', 'failed');
    }
    if (res.status === 403) return say('GitHub refused the request (403).', 'failed');
    if (!res.ok) return say(`GitHub answered ${res.status}. The diff may be too large to load this way.`, 'failed');
    const diff = await res.text();
    if (new Blob([diff]).size > 1048576) return say('That diff is over the 1 MiB limit, so it cannot be reviewed.', 'failed');
    $('diff-input').value = diff;
    say(`Loaded ${pr.owner}/${pr.repo}#${pr.number}. Press Review diff.`, 'done');
  } catch (err) {
    say(`Could not reach GitHub: ${err.message}`, 'failed');
  } finally {
    $('load-pr-btn').disabled = !!coolTimer;
  }
}

const setHash = (id) => history.replaceState(null, '', id ? `#review=${id}` : location.pathname + location.search);

function openFromHash() {
  const id = location.hash.match(/^#review=([\w-]+)$/)?.[1];
  if (id && id !== jobId) openReview(id);
}

// Reopens a review from its link: the diff, the findings and the saved comments all come from the server.
async function openReview(id) {
  if (isSubmitting) return;
  pendingReview = id;
  if (!hasAccess()) {
    setMode('compose');
    $('signin-row').hidden
      ? setState('queued', 'Enter the access token and press Enter to open the shared review.')
      : setState('queued', 'Sign in with GitHub, or enter the access token and press Enter, to open the shared review.');
    $('bearer-token').focus();
    return;
  }

  setSubmitting(true);
  resetResults();
  setMode('compose');
  setState('queued', 'Opening the shared review.');
  try {
    const res = await fetch(`/v1/reviews/${encodeURIComponent(id)}?include=diff`, { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 404) { pendingReview = ''; setHash(''); }
      fail(res.status === 404
        ? 'That review was not found. It may have passed the time it was kept for (chosen when it was made, 24 hours by default), or the service was restarted without a database to keep reviews in.'
        : `The review could not be opened (${res.status}). ${data.error?.message || ''}${res.status === 401 ? ' Check the access token, or sign in again.' : ''}`);
      return;
    }
    pendingReview = '';
    if (!signedInAs) localStorage.setItem('review_bearer_token', $('bearer-token').value.trim());
    jobId = data.jobId;
    loadedComments = data.comments || [];
    log(`Opened review ${data.jobId}.`);
    showDiff(data.diff);
    setState(data.status, stateText(data.status));
    await streamJob(data.jobId);
  } catch (err) {
    fail(`The review could not be opened: ${err.message}`);
  }
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem('review_theme', theme);
  $('theme-toggle').setAttribute('aria-label', theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}

function setSidebar(open) {
  document.body.classList.toggle('sidebar-closed', !open);
  $('sidebar-toggle').setAttribute('aria-expanded', String(open));
  $('sidebar-toggle').setAttribute('aria-label', open ? 'Hide file sidebar' : 'Show file sidebar');
  if (!isNarrow()) localStorage.setItem('review_sidebar', open ? 'open' : 'closed');
}

function syncViewButtons() {
  document.querySelectorAll('#view-seg button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === effectiveView())));
}

function setMode(mode) {
  const review = mode === 'review';
  $('compose').hidden = review;
  $('review').hidden = !review;
  $('view-seg').hidden = !review;
  $('ws-toggle').hidden = !review;
  $('meta-badge').hidden = !review;
  $('share-btn').hidden = !review || !jobId;
  $('back-btn').hidden = review || !jobId;
  $('crumb-label').textContent = review ? 'Review' : 'New review';
  $('crumb-id').hidden = !review || !jobId;
  window.scrollTo(0, 0);
}

// ---------- service info ----------

function lifetimeLabel(hours) {
  if (hours < 24 || hours % 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
  const days = hours / 24;
  return `${days} ${days === 1 ? 'day' : 'days'}`;
}

// Offers the usual lifetimes up to what the server allows, with its default preselected.
function fillLifetimes({ defaultHours, maxHours }) {
  const hours = [...new Set([1, 24, 168, 720, defaultHours, maxHours])].filter((x) => x <= maxHours).sort((a, b) => a - b);
  $('ttl').replaceChildren(...hours.map((x) => h('option', { value: String(x), selected: x === defaultHours }, lifetimeLabel(x))));
}

async function fetchSpecs() {
  try {
    const res = await fetch('/spec');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { limits, reviewLifetime } = await res.json();
    $('spec-payload').textContent = formatBytes(limits.maxPayloadBytes);
    $('spec-chunk').textContent = formatBytes(limits.chunkBytes);
    $('spec-concurrency').textContent = String(limits.maxConcurrentJobs);
    $('spec-rate').textContent = `${limits.rateLimitPerMinute} per minute`;
    if (reviewLifetime) fillLifetimes(reviewLifetime);
  } catch (err) {
    console.error('Could not load service limits:', err);
  }
}

async function checkHealth() {
  const dot = document.querySelector('#health .dot');
  try {
    const res = await fetch('/health');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    dot.dataset.state = 'up';
    $('health-text').textContent = `Up ${formatUptime(data.uptimeSeconds)}, v${data.version}`;
  } catch {
    dot.dataset.state = 'down';
    $('health-text').textContent = 'Service is not answering';
  }
}

// ---------- submit and stream ----------

async function handleSubmit(e) {
  e.preventDefault();
  if (isSubmitting) return;

  const provider = $('review-form').elements.provider.value;
  const maxFindings = parseInt($('max-findings').value, 10);
  const diff = $('diff-input').value;

  if (!signedInAs) localStorage.setItem('review_bearer_token', $('bearer-token').value.trim());

  setSubmitting(true);
  resetResults();
  setState('queued', 'Sending the diff.');
  log(`Sending the diff to the ${provider === 'llm' ? 'AI model' : 'rules'} reviewer.`);

  try {
    const response = await fetch('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ diff, options: { provider, maxFindings, ...($('ttl').value && { ttlHours: Number($('ttl').value) }) } })
    });
    const data = await response.json();

    if (!response.ok) {
      const code = data.error?.code || 'unknown';
      const message = data.error?.message || 'The server rejected the request.';
      const hint = response.status === 401 ? ' Check the access token, or sign in again.' : '';
      fail(`The review was not accepted (${response.status}, ${code}). ${message}${hint}`);
      return;
    }

    jobId = data.jobId;
    log(`Review accepted. Job ${data.jobId}.`);
    pendingReview = '';
    setHash(data.jobId);
    showDiff(diff);
    setState(data.status, stateText(data.status));
    await streamJob(data.jobId);
    refreshAi();
  } catch (err) {
    fail(`The request failed: ${err.message}`);
  }
}

async function streamJob(id) {
  try {
    const response = await fetch(`/v1/reviews/${id}/stream`, { headers: authHeaders() });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      fail(`Could not follow the review (${response.status}). ${data.error?.message || 'The event stream refused the connection.'}`);
      return;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      blocks.forEach(handleBlock);
    }
    if (buffer.trim()) handleBlock(buffer);
  } catch (err) {
    fail(`The event stream broke: ${err.message}`);
    return;
  }
  setSubmitting(false);
}

function handleBlock(block) {
  let type = '';
  let payload = '';
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) type = line.slice(6).trim();
    else if (line.startsWith('data:')) payload = line.slice(5).trim();
  }
  if (!type || !payload) return;
  try {
    handleEvent(type, JSON.parse(payload));
  } catch (err) {
    console.error('Bad event payload:', err, payload);
  }
}

function handleEvent(type, data) {
  if (type === 'status') {
    if (data.status === 'failed') return; // the done event carries the reason
    setState(data.status, stateText(data.status));
    log(`Status: ${data.status}.`);
  } else if (type === 'finding') {
    addFinding(data);
  } else if (type === 'done') {
    finish(data);
  }
}

function finish(data) {
  applyLoadedComments();
  const usage = data.usage || {};
  if (data.error) {
    setState('failed', `The review failed. ${data.error.message}`);
    log(`Failed: ${data.error.message}`, 'error');
  } else {
    const n = findingTotal;
    setState('done', n === 0 ? 'Review finished. No findings.' : `Review finished. ${n} ${n === 1 ? 'finding' : 'findings'}.`);
    log('Review finished.');
  }

  const facts = [];
  if (usage.chunks) facts.push(`Reviewed in ${usage.chunks} ${usage.chunks === 1 ? 'chunk' : 'chunks'}.`);
  if (usage.cacheHit) facts.push('This result came from the cache.');
  if (usage.failedChunks) facts.push(`${usage.failedChunks} ${usage.failedChunks === 1 ? 'chunk' : 'chunks'} could not be reviewed, so this result is partial.`);
  $('job-facts').textContent = facts.join(' ');
  $('job-facts').hidden = facts.length === 0;
  setSubmitting(false);
}

function fail(message) {
  setState('failed', message);
  log(message, 'error');
  setSubmitting(false);
}

// ---------- parsing the diff ----------

// shortcut: assumes `git diff` output (each file starts with "diff --git"); plain multi-file `diff -u` input would merge files.
function parseFiles(text) {
  const out = [];
  let file = null;
  let hunk = null;
  let oldN = 0;
  let newN = 0;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();

  const start = (path) => {
    file = { id: `file-${out.length}`, path, status: 'M', add: 0, del: 0, hunks: [] };
    hunk = null;
    out.push(file);
  };

  for (const raw of lines) {
    if (raw.startsWith('diff --git ')) {
      start(raw.match(/ b\/(.+)$/)?.[1] ?? raw.slice(11));
      continue;
    }
    const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m) {
      if (!file) start('diff');
      hunk = { header: raw, rows: [] };
      file.hunks.push(hunk);
      oldN = Number(m[1]);
      newN = Number(m[2]);
      continue;
    }
    if (!hunk) {
      if (!file) {
        if (raw.startsWith('+++ ') && raw !== '+++ /dev/null') start(raw.slice(4).replace(/^b\//, ''));
        continue;
      }
      if (raw.startsWith('new file mode') || raw === '--- /dev/null') file.status = 'A';
      else if (raw.startsWith('deleted file mode') || raw === '+++ /dev/null') file.status = 'D';
      else if (raw.startsWith('rename to ')) { file.status = 'R'; file.path = raw.slice(10); }
      continue; // other header lines (index, mode, ---, +++) are not shown
    }
    const sign = raw[0];
    if (sign === '+') { hunk.rows.push({ type: 'add', n: newN, text: raw.slice(1) }); newN++; file.add++; }
    else if (sign === '-') { hunk.rows.push({ type: 'del', o: oldN, text: raw.slice(1) }); oldN++; file.del++; }
    else if (sign === '\\') continue;
    else { hunk.rows.push({ type: 'ctx', o: oldN, n: newN, text: raw.slice(1) }); oldN++; newN++; }
  }
  return out;
}

// Groups a hunk into unchanged lines and change runs (removed lines, then added lines).
// With hideWs on, a removed and an added line that differ only in whitespace are shown as unchanged.
function layoutHunk(rows) {
  const entries = [];
  let dels = [];
  let adds = [];
  const norm = (t) => t.replace(/\s+/g, '');
  const flush = () => {
    if (!dels.length && !adds.length) return;
    if (!hideWs) {
      entries.push({ t: 'chg', dels, adds });
    } else {
      let d = [];
      let a = [];
      const emit = () => { if (d.length || a.length) entries.push({ t: 'chg', dels: d, adds: a }); d = []; a = []; };
      for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
        if (dels[i] && adds[i] && norm(dels[i].text) === norm(adds[i].text)) {
          emit();
          entries.push({ t: 'ctx', o: dels[i].o, n: adds[i].n, text: adds[i].text });
        } else {
          if (dels[i]) d.push(dels[i]);
          if (adds[i]) a.push(adds[i]);
        }
      }
      emit();
    }
    dels = [];
    adds = [];
  };
  for (const r of rows) {
    if (r.type === 'ctx') { flush(); entries.push({ t: 'ctx', o: r.o, n: r.n, text: r.text }); }
    else if (r.type === 'del') { if (adds.length) flush(); dels.push(r); }
    else adds.push(r);
  }
  flush();
  return entries;
}

// Which part of two paired lines changed: what is left after trimming the shared start and end.
function diffParts(a, b) {
  const max = Math.min(a.length, b.length);
  let p = 0;
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  // Highlight only small edits: if most of both lines changed, marking nearly all of each says nothing.
  const changed = (t) => t.length - p - s;
  if (p + s === 0 || (changed(a) > 0.6 * a.trim().length && changed(b) > 0.6 * b.trim().length)) return [null, null];
  const cut = (t) => [t.slice(0, p), t.slice(p, t.length - s), t.slice(t.length - s)];
  return [cut(a), cut(b)];
}

// ---------- rendering the files ----------

function showDiff(diff) {
  files = parseFiles(diff);
  lineKeys = new Set();
  for (const f of files) {
    fileState.set(f.path, { viewed: false, collapsed: false });
    for (const hk of f.hunks) for (const r of hk.rows) lineKeys.add(r.type === 'del' ? keyOf(f.path, 'L', r.o) : keyOf(f.path, 'R', r.n));
  }
  const add = files.reduce((s, f) => s + f.add, 0);
  const del = files.reduce((s, f) => s + f.del, 0);
  $('meta-badge').textContent = `${files.length} ${files.length === 1 ? 'file' : 'files'}  +${add} −${del}`;
  $('crumb-id').textContent = jobId.slice(0, 8);
  setMode('review');
  syncViewButtons();
  renderTree();
  renderFiles();
}

function renderFiles() {
  rowEls = new Map();
  threadEls = new Map();
  $('files').replaceChildren(...files.map(fileCard));
  for (const key of comments.keys()) renderThread(key);
}

function fileCard(file) {
  const st = fileState.get(file.path);
  const split = effectiveView() === 'split';
  const slash = file.path.lastIndexOf('/');
  const dir = slash >= 0 ? file.path.slice(0, slash + 1) : '';
  const name = file.path.slice(slash + 1);

  const card = h('section', { class: `file${st.collapsed ? ' collapsed' : ''}${st.viewed ? ' is-viewed' : ''}`, id: file.id, dataset: { path: file.path } });

  const collapse = h('button', {
    type: 'button', class: 'icon-btn', 'aria-expanded': String(!st.collapsed), 'aria-label': `Collapse ${file.path}`,
    onclick: () => {
      st.collapsed = !st.collapsed;
      card.classList.toggle('collapsed', st.collapsed);
      collapse.setAttribute('aria-expanded', String(!st.collapsed));
      collapse.firstChild.style.transform = st.collapsed ? 'rotate(-90deg)' : '';
    },
  }, icon('chev'));
  collapse.firstChild.style.transform = st.collapsed ? 'rotate(-90deg)' : '';

  const copy = h('button', {
    type: 'button', class: 'icon-btn', 'aria-label': 'Copy file path', title: 'Copy file path',
    onclick: async () => {
      try { await navigator.clipboard.writeText(file.path); } catch { return; }
      copy.setAttribute('aria-label', 'File path copied');
      copy.title = 'Copied';
      setTimeout(() => { copy.setAttribute('aria-label', 'Copy file path'); copy.title = 'Copy file path'; }, 1500);
    },
  }, icon('copy'));

  const viewed = h('input', {
    type: 'checkbox', ...(st.viewed ? { checked: true } : {}),
    onchange: (e) => {
      st.viewed = e.target.checked;
      st.collapsed = st.viewed;
      card.classList.toggle('is-viewed', st.viewed);
      card.classList.toggle('collapsed', st.collapsed);
      collapse.setAttribute('aria-expanded', String(!st.collapsed));
      collapse.firstChild.style.transform = st.collapsed ? 'rotate(-90deg)' : '';
      renderTree();
    },
  });

  const head = h('header', { class: 'file-head' },
    collapse,
    h('span', { class: 'badge', dataset: { status: file.status }, title: { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed' }[file.status] }, file.status),
    h('span', { class: 'path', title: file.path }, h('span', { class: 'dir' }, dir), name),
    copy,
    h('span', { class: 'stat' }, h('span', { class: 'add-n' }, `+${file.add}`), ' ', h('span', { class: 'del-n' }, `−${file.del}`)),
    h('label', { class: 'viewed-box' }, viewed, h('span', {}, 'Viewed')),
  );

  const body = h('div', { class: 'file-body' });
  for (const hunk of file.hunks) {
    body.append(h('div', { class: 'hunk-head' }, hunk.header));
    for (const e of layoutHunk(hunk.rows)) {
      if (e.t === 'ctx') {
        body.append(split ? splitRow(file, { o: e.o, text: e.text }, { n: e.n, text: e.text }, true) : unifiedRow(file, 'ctx', e.o, e.n, e.text));
      } else if (split) {
        for (let i = 0; i < Math.max(e.dels.length, e.adds.length); i++) {
          const d = e.dels[i];
          const a = e.adds[i];
          const parts = d && a ? diffParts(d.text, a.text) : [null, null];
          body.append(splitRow(file, d && { o: d.o, text: d.text, parts: parts[0] }, a && { n: a.n, text: a.text, parts: parts[1] }, false));
        }
      } else {
        e.dels.forEach((d, i) => body.append(unifiedRow(file, 'del', d.o, null, d.text, e.adds[i] ? diffParts(d.text, e.adds[i].text)[0] : null)));
        e.adds.forEach((a, i) => body.append(unifiedRow(file, 'add', null, a.n, a.text, e.dels[i] ? diffParts(e.dels[i].text, a.text)[1] : null)));
      }
    }
  }
  card.append(head, body);
  return card;
}

function codeCell(text, parts, extra = '') {
  const cell = h('span', { class: `code ${extra}`.trim() });
  if (parts && parts[1]) cell.append(parts[0], h('span', { class: 'hl' }, parts[1]), parts[2]);
  else cell.append(text);
  return cell;
}

// The line number cell. The "+" button inside it opens a comment on that line.
function numCell(n, key, extra = '') {
  const cell = h('span', { class: `num ${extra}`.trim() }, n ?? '');
  if (key) {
    cell.prepend(h('button', {
      type: 'button', class: 'add-comment', title: 'Add a comment', 'aria-label': `Add a comment on line ${n}`,
      onclick: () => openComposer(key),
    }, '+'));
  }
  return cell;
}

function unifiedRow(file, kind, o, n, text, parts) {
  const key = kind === 'del' ? keyOf(file.path, 'L', o) : keyOf(file.path, 'R', n);
  const row = h('div', { class: `row u is-${kind}`, dataset: { rid: ++rowSeq } },
    numCell(kind === 'add' ? '' : o, kind === 'del' ? key : null),
    numCell(kind === 'del' ? '' : n, kind === 'del' ? null : key),
    h('span', { class: 'mark' }, kind === 'add' ? '+' : kind === 'del' ? '−' : ''),
    codeCell(text, parts)
  );
  rowEls.set(key, row);
  return row;
}

function splitRow(file, l, r, ctx) {
  const lc = l ? (ctx ? '' : 'cell-del') : 'cell-empty';
  const rc = r ? (ctx ? '' : 'cell-add') : 'cell-empty';
  const lKey = l && !ctx ? keyOf(file.path, 'L', l.o) : null;
  const rKey = r ? keyOf(file.path, 'R', r.n) : null;
  const row = h('div', { class: 'row s', dataset: { rid: ++rowSeq } },
    numCell(l ? l.o : '', lKey, lc),
    h('span', { class: `mark ${lc}` }, l && !ctx ? '−' : ''),
    l ? codeCell(l.text, l.parts, lc) : h('span', { class: `code ${lc}` }),
    numCell(r ? r.n : '', rKey, rc),
    h('span', { class: `mark ${rc}` }, r && !ctx ? '+' : ''),
    r ? codeCell(r.text, r.parts, rc) : h('span', { class: `code ${rc}` })
  );
  if (lKey) rowEls.set(lKey, row);
  if (rKey) rowEls.set(rKey, row);
  return row;
}

// ---------- the file tree ----------

function renderTree() {
  const q = $('file-filter').value.trim().toLowerCase();
  const nav = $('tree');
  chipEls = new Map();
  if (!files.length) {
    nav.replaceChildren(h('p', { class: 'side-empty' }, 'Changed files appear here once you review a diff.'));
    return;
  }
  const root = { name: '', folders: new Map(), files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let node = root;
    for (const seg of parts.slice(0, -1)) {
      if (!node.folders.has(seg)) node.folders.set(seg, { name: seg, folders: new Map(), files: [] });
      node = node.folders.get(seg);
    }
    node.files.push({ name: parts[parts.length - 1], file });
  }
  const list = treeList(root, q, '');
  nav.replaceChildren(list.children.length ? list : h('p', { class: 'side-empty' }, 'No files match that filter.'));
  updateCounts();
}

function treeList(node, q, prefix) {
  const ul = h('ul');
  for (const folder of [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    let cur = folder;
    let name = folder.name;
    let path = prefix + folder.name;
    while (!cur.files.length && cur.folders.size === 1) { // show a/b/c as one row
      cur = [...cur.folders.values()][0];
      name += `/${cur.name}`;
      path += `/${cur.name}`;
    }
    const child = treeList(cur, q, `${path}/`);
    if (!child.children.length) continue;
    const closed = folderClosed.has(path);
    ul.append(h('li', {},
      h('button', {
        type: 'button', class: 'folder', 'aria-expanded': String(!closed),
        onclick: () => { closed ? folderClosed.delete(path) : folderClosed.add(path); renderTree(); },
      }, icon('chev', 'chev'), name),
      closed ? null : child
    ));
  }
  for (const { name, file } of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
    if (q && !file.path.toLowerCase().includes(q)) continue;
    const chip = h('span', { class: 'count', hidden: true });
    chipEls.set(file.path, chip);
    ul.append(h('li', {}, h('a', {
      class: `leaf${fileState.get(file.path)?.viewed ? ' viewed' : ''}`, href: `#${file.id}`, title: file.path,
      // Scroll in code: following the #file-N anchor would replace the review link in the address bar.
      onclick: (e) => { e.preventDefault(); $(file.id)?.scrollIntoView(); if (isNarrow()) setSidebar(false); },
    },
      h('span', { class: 'badge', dataset: { status: file.status } }, file.status),
      h('span', { class: 'name' }, name),
      chip,
      h('span', { class: 'stat' }, h('span', { class: 'add-n' }, `+${file.add}`), ' ', h('span', { class: 'del-n' }, `−${file.del}`))
    )));
  }
  return ul;
}

function updateCounts() {
  for (const [path, chip] of chipEls) {
    const n = perFile.get(path) || 0;
    chip.textContent = String(n);
    chip.hidden = n === 0;
    chip.setAttribute('aria-label', `${n} ${n === 1 ? 'finding' : 'findings'}`);
  }
}

// ---------- comment threads ----------

function addFinding(f) {
  findingTotal++;
  counts[f.severity] = (counts[f.severity] || 0) + 1;
  perFile.set(f.path, (perFile.get(f.path) || 0) + 1);
  renderTally();
  updateCounts();
  log(`Found ${f.severity} issue in ${f.path} line ${f.line}.`);

  const comment = { kind: 'finding', author: 'Diff Review', initials: 'DR', time: new Date(), finding: f };
  const key = keyOf(f.path, 'R', f.line);
  if (lineKeys.has(key)) {
    comments.set(key, [...(comments.get(key) || []), comment]);
    renderThread(key);
    if (findingTotal === 1) threadEls.get(key)?.scrollIntoView({ block: 'center' });
  } else {
    $('unplaced').hidden = false;
    $('unplaced-list').append(h('div', { class: 'thread' }, commentEl(comment, true)));
  }
}

// Builds or refreshes the thread under a line from the comments model, keeping an open composer.
function renderThread(key) {
  const list = comments.get(key) || [];
  const row = rowEls.get(key);
  if (!row) return;
  let el = threadEls.get(key);
  const composer = el?.querySelector('.composer') || null;

  if (!list.length && !composer) {
    el?.remove();
    threadEls.delete(key);
    row.classList.remove('has-thread');
    return;
  }
  if (!el) {
    el = h('div', { class: `thread${effectiveView() === 'split' ? ' in-split' : ''}`, dataset: { key, rid: row.dataset.rid } });
    threadEls.set(key, el);
    let anchor = row; // keep several threads on one row in order
    while (anchor.nextElementSibling?.classList.contains('thread') && anchor.nextElementSibling.dataset.rid === row.dataset.rid) anchor = anchor.nextElementSibling;
    anchor.after(el);
  }
  el.replaceChildren(...list.map((c) => commentEl(c)), ...(composer ? [composer] : list.length ? [replyForm(key)] : []));
  row.classList.add('has-thread');
}

function commentEl(c, withLocation = false) {
  const f = c.finding;
  return h('div', { class: 'comment' },
    h('div', { class: 'comment-head' },
      c.login
        ? h('img', { class: 'avatar me', alt: '', src: `https://github.com/${encodeURIComponent(c.login)}.png?size=40` })
        : h('span', { class: `avatar${c.kind === 'user' ? ' me' : ''}`, 'aria-hidden': 'true' }, c.initials),
      h('span', { class: 'author' }, c.author),
      f && h('span', { class: 'sev-chip', dataset: { severity: f.severity } }, cap(f.severity)),
      f && h('span', { class: 'rule' }, `${f.category}, ${f.ruleId}`),
      h('time', { class: 'when', datetime: c.time.toISOString() }, c.time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))
    ),
    h('div', { class: 'md' }, renderMarkdown(commentBody(c, withLocation)))
  );
}

function commentBody(c, withLocation) {
  if (c.kind === 'user') return c.body;
  const f = c.finding;
  const parts = [`**${f.title.replace(/[*`]/g, '')}**`];
  if (withLocation) parts.push(`\`${f.path.replace(/`/g, '')}:${f.line}\``);
  if (withLocation && f.evidence) parts.push('```\n' + f.evidence + '\n```');
  if (f.suggestion) parts.push(`**Suggested fix:** ${f.suggestion}`);
  if (f.suggestedCode) parts.push('```\n' + f.suggestedCode + '\n```');
  return parts.join('\n\n');
}

const userComment = (c) => ({ kind: 'user', author: c.author, login: c.login, initials: (c.author[0] || '?').toUpperCase(), time: new Date(c.createdAt), body: c.body });

function addUserComment(key, saved) {
  comments.set(key, [...(comments.get(key) || []), userComment(saved)]);
}

// Comments saved on the server for a reopened review. They go after the findings, which are older.
function applyLoadedComments() {
  for (const c of loadedComments) {
    if (!lineKeys.has(c.key)) continue;
    addUserComment(c.key, c);
    renderThread(c.key);
  }
  loadedComments = [];
}

// Saves a comment on the server so that everyone who opens the review link sees it.
async function saveComment(key, body) {
  const res = await fetch(`/v1/reviews/${encodeURIComponent(jobId)}/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ key, body, author: $('author-name').value.trim() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error?.message || `The server answered ${res.status}.`);
  addUserComment(key, data);
}

function replyForm(key) {
  const input = h('input', { type: 'text', placeholder: 'Reply…', 'aria-label': 'Reply to this thread', autocomplete: 'off' });
  const error = h('p', { class: 'form-error', role: 'alert' });
  return h('form', {
    class: 'reply',
    onsubmit: async (e) => {
      e.preventDefault();
      if (!input.value.trim() || input.disabled) return;
      input.disabled = true;
      try {
        await saveComment(key, input.value.trim());
        renderThread(key);
        threadEls.get(key)?.querySelector('.reply input')?.focus();
      } catch (err) {
        input.disabled = false;
        error.textContent = `The reply was not saved. ${err.message}`;
      }
    },
  }, input, error);
}

function openComposer(key) {
  if (!rowEls.has(key)) return;
  if (!threadEls.has(key)) {
    // an empty thread element is created by renderThread once a composer exists, so seed it here
    const row = rowEls.get(key);
    const el = h('div', { class: `thread${effectiveView() === 'split' ? ' in-split' : ''}`, dataset: { key, rid: row.dataset.rid } });
    threadEls.set(key, el);
    let anchor = row;
    while (anchor.nextElementSibling?.classList.contains('thread') && anchor.nextElementSibling.dataset.rid === row.dataset.rid) anchor = anchor.nextElementSibling;
    anchor.after(el);
  }
  const el = threadEls.get(key);
  if (el.querySelector('.composer')) { el.querySelector('textarea').focus(); return; }

  const text = h('textarea', { placeholder: 'Leave a comment. Markdown works: `code`, **bold** and fenced code blocks.', 'aria-label': 'New comment' });
  const error = h('p', { class: 'form-error', role: 'alert' });
  const send = h('button', { type: 'submit', class: 'btn primary' }, 'Comment');
  const submit = async () => {
    if (!text.value.trim() || send.disabled) return;
    send.disabled = true;
    error.textContent = '';
    try {
      await saveComment(key, text.value.trim());
      composer.remove();
      renderThread(key);
    } catch (err) {
      send.disabled = false;
      error.textContent = `The comment was not saved. ${err.message}`;
    }
  };
  const composer = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); submit(); } },
    text,
    error,
    h('div', { class: 'composer-actions' },
      h('button', { type: 'button', class: 'btn', onclick: () => { composer.remove(); renderThread(key); } }, 'Cancel'),
      send
    )
  );
  text.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });
  el.append(composer);
  rowEls.get(key).classList.add('has-thread');
  text.focus();
}

// A small, safe Markdown subset: paragraphs, `code`, **bold** and fenced code blocks.
function renderMarkdown(src) {
  const frag = document.createDocumentFragment();
  let para = [];
  let code = null;
  const flush = () => {
    if (para.length) frag.append(h('p', {}, ...inline(para.join('\n'))));
    para = [];
  };
  for (const line of src.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (code) { frag.append(h('pre', {}, h('code', {}, code.join('\n')))); code = null; }
      else { flush(); code = []; }
    } else if (code) code.push(line);
    else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  if (code) frag.append(h('pre', {}, h('code', {}, code.join('\n'))));
  return frag;
}

function inline(text) {
  const out = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(m[1] !== undefined ? h('code', {}, m[1]) : h('strong', {}, m[2]));
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

// ---------- state helpers ----------

function renderTally() {
  const tally = $('tally');
  tally.replaceChildren(
    ...SEVERITIES.filter((s) => counts[s]).map((s) => h('li', { dataset: { severity: s } }, `${counts[s]} ${s}`))
  );
  tally.hidden = findingTotal === 0;
}

function resetResults() {
  counts = {};
  findingTotal = 0;
  jobId = '';
  $('back-btn').hidden = true; // the review it went back to is being replaced
  loadedComments = [];
  files = [];
  lineKeys = new Set();
  comments.clear();
  fileState.clear();
  perFile.clear();
  rowEls = new Map();
  threadEls = new Map();
  $('tally').replaceChildren();
  $('tally').hidden = true;
  $('job-facts').hidden = true;
  $('unplaced-list').replaceChildren();
  $('unplaced').hidden = true;
  $('log-console').replaceChildren();
  $('files').replaceChildren();
}

function setSubmitting(on) {
  isSubmitting = on;
  $('submit-btn').disabled = on;
  $('submit-btn').textContent = on ? 'Reviewing…' : 'Review diff';
  $('edit-diff-btn').disabled = on;
}

function setState(state, text) {
  for (const id of ['job-state', 'compose-status']) {
    $(id).dataset.state = state;
    $(id).textContent = text;
  }
}

function stateText(status) {
  return { queued: 'Queued. Waiting for a free worker.', running: 'Reviewing the diff.', done: 'Review finished.' }[status] || status;
}

function log(msg, kind = '') {
  const list = $('log-console');
  list.append(h('li', { dataset: kind ? { kind } : {} }, `${new Date().toLocaleTimeString()}  ${msg}`));
  list.scrollTop = list.scrollHeight;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  const sizes = ['B', 'KiB', 'MiB', 'GiB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), sizes.length - 1);
  return `${parseFloat((bytes / 1024 ** i).toFixed(2))} ${sizes[i]}`;
}

function formatUptime(seconds) {
  if (seconds < 60) return `${Math.floor(seconds)} s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

document.addEventListener('DOMContentLoaded', init);

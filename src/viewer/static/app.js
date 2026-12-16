// Audit viewer client. Builds every node with DOM APIs and textContent: the page's CSP enforces
// Trusted Types with no policies, so any HTML-string sink would throw.

import { Pending, reconcile, sameState } from './live.js';

const RANGES = {
  '15m': 15 * 60e3,
  '1h': 60 * 60e3,
  '24h': 24 * 60 * 60e3,
  '7d': 7 * 24 * 60 * 60e3,
};
const RANGE_TEXT = {
  '15m': 'in the last 15 minutes',
  '1h': 'in the last hour',
  '24h': 'in the last 24 hours',
  '7d': 'in the last 7 days',
  all: 'in all time',
  custom: 'in the chosen range',
};
const DEFAULT_RANGE = '24h';
const PAGE_SIZE = 100;
const POLL_LIMIT = 200;
const POLL_MS = 3000;
const MAX_POLL_MS = 30000;
const META_MS = 60000;
const MAX_ROWS = 2000;
const NONE = '__none__';
const DECISION_LABEL = { allowed: 'Allowed', blocked: 'Blocked', failed: 'Failed' };
const REASON_LABEL = {
  allowed: 'Why it was allowed',
  blocked: 'Why it was blocked',
  failed: 'Why it failed',
};

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
const ui = {
  demo: $('demo'),
  subtitle: $('subtitle'),
  form: $('filters'),
  q: /** @type {HTMLInputElement} */ ($('q')),
  range: /** @type {HTMLSelectElement} */ ($('range')),
  from: /** @type {HTMLInputElement} */ ($('from')),
  to: /** @type {HTMLInputElement} */ ($('to')),
  component: /** @type {HTMLSelectElement} */ ($('component')),
  provider: /** @type {HTMLSelectElement} */ ($('provider')),
  destination: /** @type {HTMLInputElement} */ ($('destination')),
  destinations: $('destinations'),
  chips: [...document.querySelectorAll('.chip[data-decision]')],
  clear: /** @type {HTMLButtonElement} */ ($('clear')),
  filtersToggle: $('filters-toggle'),
  filterCount: $('filter-count'),
  live: $('live-toggle'),
  liveLabel: $('live-label'),
  updated: $('updated'),
  traceBanner: $('trace-banner'),
  traceTitle: $('trace-banner-title'),
  traceStats: $('trace-banner-stats'),
  traceClear: $('trace-clear'),
  layout: /** @type {HTMLElement} */ (document.querySelector('.layout')),
  timelinePanel: /** @type {HTMLElement} */ (document.querySelector('.timeline-panel')),
  topbar: /** @type {HTMLElement} */ (document.querySelector('.topbar')),
  skip: /** @type {HTMLElement} */ (document.querySelector('.skip')),
  summary: $('summary'),
  banner: $('banner'),
  bannerText: $('banner-text'),
  bannerRetry: $('banner-retry'),
  columns: /** @type {HTMLElement} */ (document.querySelector('.columns')),
  timeline: $('timeline'),
  state: $('state'),
  stateTitle: $('state-title'),
  stateText: $('state-text'),
  stateAction: $('state-action'),
  loadMore: /** @type {HTMLButtonElement} */ ($('load-more')),
  detail: $('detail'),
  detailClose: $('detail-close'),
  detailBadge: $('detail-badge'),
  detailTitle: $('detail-title'),
  detailTime: $('detail-time'),
  detailReason: $('detail-reason'),
  detailReasonLabel: $('detail-reason-label'),
  detailReasonText: $('detail-reason-text'),
  detailMethod: $('detail-method'),
  detailDestination: $('detail-destination'),
  detailFields: $('detail-fields'),
  detailTrace: /** @type {HTMLButtonElement} */ ($('detail-trace')),
  detailTraceId: $('detail-trace-id'),
  copyTrace: $('copy-trace'),
  related: $('related'),
  announcer: $('announcer'),
};

const overlayQuery = window.matchMedia('(max-width: 1200px)');

function defaults() {
  return {
    q: '',
    range: DEFAULT_RANGE,
    from: '',
    to: '',
    component: '',
    provider: '',
    destination: '',
    decisions: new Set(),
    trace: '',
  };
}

let filters = defaults();
/** Filters to restore when leaving a trace drilldown. */
let savedFilters = null;
/** Loaded records, newest (highest id) first. */
let records = [];
const rowsById = new Map();
let hasMore = false;
let selectedId = null;
let detailRecord = null;
let live = true;
let generation = 0;
let listAbort = null;
let pollTimer = 0;
let polling = false;
let failures = 0;
let meta = null;
let lastStatus = null;
let scrim = null;
let returnFocus = null;
/** Unfinished records the gate may still rewrite; polls re-read them. */
const pending = new Pending();

// ---------------------------------------------------------------------------------------------
// Helpers

function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat())
    if (child !== null && child !== undefined) node.append(child);
  return node;
}

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function getJson(path, params, signal) {
  const url = params && [...params].length ? `${path}?${params}` : path;
  let response;
  try {
    response = await fetch(url, {
      signal,
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError(0, 'network', 'The viewer is not responding. Is it still running?');
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    // Fall through with a generic message.
  }
  if (!response.ok) {
    throw new ApiError(
      response.status,
      body?.error ?? 'http',
      body?.message ?? `The viewer answered with HTTP ${response.status}.`,
    );
  }
  return body;
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

function sameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const longDate = new Intl.DateTimeFormat(undefined, {
  weekday: 'short',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
});

function fmtClock(ms) {
  const d = new Date(ms);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return sameDay(d, new Date()) ? clock : `${shortDate.format(d)} ${clock.slice(0, 5)}`;
}

function fmtFull(ms) {
  const d = new Date(ms);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
  return `${longDate.format(d)}, ${clock}`;
}

function fmtAgo(ms) {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < -5) return 'in the future';
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function fmtDuration(ms) {
  if (!Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)} s`;
  const m = Math.floor(ms / 60000);
  return `${m}m ${Math.round((ms % 60000) / 1000)}s`;
}

function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}

const fmtCount = (n) => n.toLocaleString();
const plural = (n, word) => `${fmtCount(n)} ${word}${n === 1 ? '' : 's'}`;

function statusClass(status) {
  if (status === null) return 'status-none';
  if (status < 300) return 'status-ok';
  if (status < 400) return 'status-redirect';
  return 'status-error';
}

function toLocalInput(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fromLocalInput(value) {
  if (!value) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : null;
}

function announce(text) {
  ui.announcer.textContent = '';
  // A fresh text node makes screen readers repeat identical messages.
  window.setTimeout(() => (ui.announcer.textContent = text), 50);
}

function badge(decision) {
  return h(
    'span',
    { class: `badge ${decision}` },
    h('span', { class: `glyph ${decision}`, 'aria-hidden': 'true' }),
    DECISION_LABEL[decision] ?? decision,
  );
}

// ---------------------------------------------------------------------------------------------
// Filters, URL state and API parameters

function activeFilterCount(f = filters) {
  let n = 0;
  if (f.range !== DEFAULT_RANGE) n += 1;
  if (f.component) n += 1;
  if (f.provider) n += 1;
  if (f.destination) n += 1;
  if (f.decisions.size) n += 1;
  return n;
}

function hasAnyFilter() {
  return activeFilterCount() > 0 || filters.q !== '' || filters.trace !== '';
}

function readUrl() {
  const p = new URLSearchParams(location.search);
  const f = defaults();
  f.q = p.get('q') ?? '';
  const range = p.get('range');
  if (range && range in RANGE_TEXT) f.range = range;
  f.from = p.get('from') ?? '';
  f.to = p.get('to') ?? '';
  f.component = p.get('component') ?? '';
  f.provider = p.get('provider') ?? '';
  f.destination = p.get('destination') ?? '';
  for (const d of (p.get('outcome') ?? '').split(',')) if (d in DECISION_LABEL) f.decisions.add(d);
  f.trace = p.get('trace') ?? '';
  filters = f;
  const id = Number(p.get('id'));
  selectedId = Number.isSafeInteger(id) && id > 0 ? id : null;
}

function writeUrl() {
  const p = new URLSearchParams();
  if (filters.q) p.set('q', filters.q);
  if (filters.range !== DEFAULT_RANGE) p.set('range', filters.range);
  if (filters.range === 'custom') {
    if (filters.from) p.set('from', filters.from);
    if (filters.to) p.set('to', filters.to);
  }
  if (filters.component) p.set('component', filters.component);
  if (filters.provider) p.set('provider', filters.provider);
  if (filters.destination) p.set('destination', filters.destination);
  if (filters.decisions.size) p.set('outcome', [...filters.decisions].join(','));
  if (filters.trace) p.set('trace', filters.trace);
  if (selectedId !== null) p.set('id', String(selectedId));
  const query = p.toString();
  history.replaceState(null, '', query ? `?${query}` : location.pathname);
}

function syncControls() {
  ui.q.value = filters.q;
  ui.range.value = filters.range;
  ui.from.value = filters.from;
  ui.to.value = filters.to;
  for (const node of document.querySelectorAll('.custom-range'))
    node.hidden = filters.range !== 'custom';
  ui.component.value = filters.component;
  ensureProviderOption(filters.provider);
  ui.provider.value = filters.provider;
  ui.destination.value = filters.destination;
  for (const chip of ui.chips)
    chip.setAttribute('aria-pressed', String(filters.decisions.has(chip.dataset.decision)));
  const count = activeFilterCount();
  ui.filterCount.hidden = count === 0;
  ui.filterCount.textContent = String(count);
  ui.filtersToggle.setAttribute(
    'aria-label',
    count ? `Filters, ${count} active` : 'Filters, none active',
  );
  ui.clear.disabled = !hasAnyFilter();
}

/** Time bounds for the current range, resolved against the clock at request time. */
function timeBounds() {
  if (filters.trace) return { from: null, to: null };
  if (filters.range in RANGES) return { from: Date.now() - RANGES[filters.range], to: null };
  if (filters.range === 'custom')
    return { from: fromLocalInput(filters.from), to: fromLocalInput(filters.to) };
  return { from: null, to: null };
}

function filterParams() {
  const p = new URLSearchParams();
  if (filters.q) p.set('q', filters.q);
  if (filters.component) p.append('component', filters.component);
  if (filters.provider) p.append('provider', filters.provider === NONE ? '' : filters.provider);
  if (filters.destination) p.set('destination', filters.destination);
  for (const d of filters.decisions) p.append('decision', d);
  if (filters.trace) p.set('trace', filters.trace);
  const { from, to } = timeBounds();
  if (from !== null) p.set('from', String(from));
  if (to !== null) p.set('to', String(to));
  return p;
}

function filtersChanged() {
  writeUrl();
  syncControls();
  void reload();
}

let debounceTimer = 0;
function debounced(fn) {
  window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(fn, 250);
}

function clearFilters() {
  const trace = filters.trace;
  filters = defaults();
  savedFilters = null;
  if (trace) announce('Showing all requests');
  filtersChanged();
}

function enterTrace(trace) {
  if (!trace || filters.trace === trace) return;
  if (!filters.trace) savedFilters = { ...filters, decisions: new Set(filters.decisions) };
  filters = { ...defaults(), trace, range: 'all' };
  filtersChanged();
  if (overlayQuery.matches) closeDetail();
  ui.timeline.scrollIntoView({ block: 'nearest' });
  announce('Timeline filtered to one trace');
}

function leaveTrace() {
  filters = savedFilters ?? defaults();
  filters.trace = '';
  savedFilters = null;
  filtersChanged();
  announce('Showing all requests');
}

// ---------------------------------------------------------------------------------------------
// Timeline rendering

function rowLabel(r) {
  const parts = [
    DECISION_LABEL[r.decision] ?? r.decision,
    r.operation,
    `${r.method} ${r.destination}`,
    r.status === null ? 'no status' : `status ${r.status}`,
    fmtDuration(r.durationMs),
    r.component,
    r.provider ? `provider ${r.provider}` : null,
    fmtAgo(r.time),
  ];
  return parts.filter(Boolean).join(', ');
}

function rowNode(r) {
  const summaryLine = h(
    'span',
    { class: 'cell-meta', 'aria-hidden': 'true' },
    h('span', { text: r.component }),
    h('span', {
      class: statusClass(r.status),
      text: r.status === null ? 'no status' : String(r.status),
    }),
    h('span', { text: fmtDuration(r.durationMs) }),
    r.provider ? h('span', { text: r.model ? `${r.provider} · ${r.model}` : r.provider }) : null,
  );
  const button = h(
    'button',
    {
      type: 'button',
      class: 'row',
      tabindex: '-1',
      'data-id': r.id,
      'aria-label': rowLabel(r),
      'aria-current': r.id === selectedId ? 'true' : 'false',
    },
    h(
      'span',
      { class: 'cell-time', title: fmtFull(r.time) },
      h('span', { class: 'clock', text: fmtClock(r.time) }),
      h('span', { class: 'ago', 'data-time': r.time, text: fmtAgo(r.time) }),
    ),
    h('span', { class: 'cell-outcome' }, badge(r.decision)),
    h('span', { class: 'cell-component' }, h('span', { class: 'pill', text: r.component })),
    h('span', { class: 'cell-op', title: r.operation, text: r.operation }),
    h(
      'span',
      { class: 'cell-request', title: `${r.method} ${r.destination}` },
      h('span', { class: 'method', text: r.method }),
      r.destination,
    ),
    h('span', {
      class: `cell-status ${statusClass(r.status)}`,
      text: r.status === null ? '—' : String(r.status),
    }),
    h('span', { class: 'cell-duration', text: fmtDuration(r.durationMs) }),
    summaryLine,
  );
  const li = h('li', {}, button);
  rowsById.set(r.id, li);
  return li;
}

function focusedRow() {
  const row = document.activeElement?.closest?.('.row[data-id]');
  return row && ui.timeline.contains(row) ? row : null;
}

function updateRovingFocus() {
  const rows = ui.timeline.querySelectorAll('.row');
  let target = focusedRow();
  if (!target && selectedId !== null) target = rowsById.get(selectedId)?.firstElementChild;
  if (!target || !target.isConnected) target = rows[0] ?? null;
  for (const row of rows) row.setAttribute('tabindex', row === target ? '0' : '-1');
}

function renderTimeline() {
  rowsById.clear();
  ui.timeline.replaceChildren(...records.map(rowNode));
  ui.timeline.setAttribute('aria-busy', 'false');
  ui.loadMore.hidden = !hasMore;
  ui.columns.hidden = records.length === 0;
  updateRovingFocus();
  renderEmptyState();
}

function renderSkeleton() {
  const rows = Array.from({ length: 6 }, (_, i) =>
    h(
      'li',
      { class: 'skeleton', 'aria-hidden': 'true' },
      h(
        'div',
        { class: 'row' },
        ...[70, 60, 55, 80, 90 - i * 6, 50, 60].map((w) =>
          h('span', {}, h('span', { class: 'bar', 'data-w': w })),
        ),
      ),
    ),
  );
  ui.timeline.replaceChildren(...rows);
  for (const bar of ui.timeline.querySelectorAll('.bar')) bar.style.width = `${bar.dataset.w}%`;
  ui.timeline.setAttribute('aria-busy', 'true');
  ui.state.hidden = true;
  ui.loadMore.hidden = true;
  ui.columns.hidden = false;
}

function showState(kind, title, text, action) {
  ui.state.hidden = false;
  ui.state.className = `state ${kind}`;
  ui.stateTitle.textContent = title;
  ui.stateText.textContent = text;
  if (action) {
    ui.stateAction.hidden = false;
    ui.stateAction.textContent = action.label;
    ui.stateAction.onclick = action.run;
  } else {
    ui.stateAction.hidden = true;
    ui.stateAction.onclick = null;
  }
}

function renderEmptyState() {
  if (records.length) {
    ui.state.hidden = true;
    return;
  }
  if (filters.trace) {
    showState('empty', 'No requests in this trace', 'The trace may have aged out of retention.', {
      label: 'Show all requests',
      run: leaveTrace,
    });
  } else if (hasAnyFilter()) {
    const newest = meta?.newest;
    const span = RANGES[filters.range];
    const stale = newest && span && newest.time < Date.now() - span;
    if (stale && activeFilterCount() === 1 && !filters.q) {
      showState(
        'empty',
        `No requests ${RANGE_TEXT[filters.range]}`,
        `The most recent request was ${fmtAgo(newest.time)}, at ${fmtFull(newest.time)}.`,
        {
          label: 'Show all time',
          run: () => {
            filters.range = 'all';
            filtersChanged();
          },
        },
      );
    } else {
      showState(
        'empty',
        'No requests match these filters',
        'Try a wider time range, fewer filters or a shorter search.',
        { label: 'Clear filters', run: clearFilters },
      );
    }
  } else {
    showState(
      'empty',
      'No requests recorded yet',
      live
        ? 'Outbound requests appear here as soon as the gate logs them. Live updates are on.'
        : 'Outbound requests appear here as soon as the gate logs them. Turn on live updates to watch for them.',
    );
  }
}

function showLoadError(error) {
  records = [];
  rowsById.clear();
  ui.timeline.replaceChildren();
  ui.timeline.setAttribute('aria-busy', 'false');
  ui.columns.hidden = true;
  ui.loadMore.hidden = true;
  ui.summary.replaceChildren();
  if (error.code === 'unavailable') {
    showState('error', 'Audit log unavailable', `${error.message} The viewer will keep checking.`, {
      label: 'Check again',
      run: () => void reload(),
    });
  } else if (error.code === 'bad_request') {
    showState('error', 'These filters could not be applied', error.message, {
      label: 'Clear filters',
      run: clearFilters,
    });
  } else {
    showState('error', 'Couldn’t load requests', error.message, {
      label: 'Try again',
      run: () => void reload(),
    });
  }
}

function renderSummary(summary) {
  const total = summary.capped ? `${fmtCount(summary.total)}+` : fmtCount(summary.total);
  const scope = filters.trace ? 'in this trace' : RANGE_TEXT[filters.range];
  const nodes = [h('span', { text: `${total} request${summary.total === 1 ? '' : 's'} ${scope}` })];
  for (const decision of ['allowed', 'blocked', 'failed']) {
    const n = summary.counts[decision];
    if (!n) continue;
    nodes.push(
      h(
        'span',
        { class: `tally ${decision}` },
        h('span', { class: `glyph ${decision}`, 'aria-hidden': 'true' }),
        `${fmtCount(n)} ${decision}`,
      ),
    );
  }
  if (summary.capped) nodes.push(h('span', { text: 'counts cover the newest 10,000' }));
  ui.summary.replaceChildren(...nodes);
}

function refreshAgo() {
  for (const node of document.querySelectorAll('.ago[data-time]'))
    node.textContent = fmtAgo(Number(node.dataset.time));
}

// ---------------------------------------------------------------------------------------------
// Loading and live updates

function setConnection(ok, message) {
  // A poll after an error does a full reload rather than splicing onto stale rows.
  lastStatus = ok ? 'ok' : 'error';
  if (ok) {
    failures = 0;
    ui.banner.hidden = true;
    ui.live.classList.remove('offline');
    ui.liveLabel.textContent = live ? 'Live' : 'Paused';
    const now = new Date();
    ui.updated.textContent = `Updated ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  } else {
    ui.live.classList.add('offline');
    ui.liveLabel.textContent = 'Offline';
    ui.updated.textContent = '';
    if (records.length) {
      ui.banner.hidden = false;
      ui.bannerText.textContent = message;
    }
  }
}

async function loadSummary(gen) {
  try {
    const summary = await getJson('/api/summary', filterParams());
    if (gen === generation) renderSummary(summary);
  } catch {
    if (gen === generation) ui.summary.replaceChildren();
  }
}

async function reload({ quiet = false } = {}) {
  const gen = ++generation;
  listAbort?.abort();
  const abort = new AbortController();
  listAbort = abort;
  window.clearTimeout(pollTimer);
  if (!quiet) renderSkeleton();
  const params = filterParams();
  params.set('limit', String(PAGE_SIZE));
  try {
    const list = await getJson('/api/records', params, abort.signal);
    if (gen !== generation) return;
    records = list.records;
    hasMore = list.hasMore;
    pending.note(records);
    renderTimeline();
    setConnection(true);
    void loadSummary(gen);
    if (filters.trace) void loadTraceBanner(gen);
    if (!meta) void loadMeta();
  } catch (error) {
    if (error.name === 'AbortError' || gen !== generation) return;
    failures += 1;
    setConnection(false, error.message);
    showLoadError(error);
  } finally {
    if (gen === generation) {
      ui.traceBanner.hidden = !filters.trace;
      schedulePoll();
    }
  }
}

async function loadOlder() {
  const oldest = records.at(-1);
  if (!oldest) return;
  const gen = generation;
  ui.loadMore.disabled = true;
  ui.loadMore.textContent = 'Loading…';
  const params = filterParams();
  params.set('before', String(oldest.id));
  params.set('limit', String(PAGE_SIZE));
  try {
    const page = await getJson('/api/records', params);
    if (gen !== generation) return;
    const fresh = page.records.filter((r) => !rowsById.has(r.id));
    pending.note(fresh);
    records.push(...fresh);
    hasMore = page.hasMore;
    ui.timeline.append(...fresh.map(rowNode));
    ui.loadMore.hidden = !hasMore;
    updateRovingFocus();
    announce(`Loaded ${plural(fresh.length, 'older request')}`);
  } catch (error) {
    announce(`Couldn’t load older requests: ${error.message}`);
  } finally {
    ui.loadMore.disabled = false;
    ui.loadMore.textContent = 'Load older requests';
  }
}

function schedulePoll(delay = POLL_MS) {
  window.clearTimeout(pollTimer);
  if (!live) return;
  const backoff = failures ? Math.min(MAX_POLL_MS, POLL_MS * 2 ** failures) : delay;
  pollTimer = window.setTimeout(poll, backoff);
}

function pruneToWindow() {
  const { from } = timeBounds();
  if (from === null || filters.range === 'custom') return 0;
  let removed = 0;
  records = records.filter((r) => {
    if (r.time >= from) return true;
    rowsById.get(r.id)?.remove();
    rowsById.delete(r.id);
    removed += 1;
    return false;
  });
  return removed;
}

/** Inserts newly matching rows at their place by ID, leaving existing nodes where they are. */
function insertRows(added) {
  const ids = new Set(added.map((r) => r.id));
  let next = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const r = records[i];
    if (!ids.has(r.id)) {
      next = rowsById.get(r.id) ?? next;
      continue;
    }
    const li = rowNode(r);
    li.classList.add('fresh');
    ui.timeline.insertBefore(li, next);
    next = li;
  }
}

function dropRow(id) {
  rowsById.get(id)?.remove();
  rowsById.delete(id);
}

/** Applies one `/api/updates` reply, keeping keyboard focus on the same row or its neighbour. */
function applyUpdate(update, gen) {
  const focusId = Number(focusedRow()?.dataset.id) || null;
  const { added, changed, removed, events, ...rest } = reconcile(records, hasMore, update, pending);
  records = rest.records;
  for (const id of removed) dropRow(id);
  for (const r of changed) {
    const old = rowsById.get(r.id);
    const li = rowNode(r);
    li.classList.add('fresh');
    old?.replaceWith(li);
  }
  if (added.length) insertRows(added);
  const pruned = pruneToWindow();
  while (records.length > MAX_ROWS) {
    dropRow(records.pop().id);
    hasMore = true;
  }
  if (focusId !== null && !focusedRow()) {
    const target = rowsById.get(focusId) ?? rowsById.get(records.find((r) => r.id < focusId)?.id);
    (target ?? rowsById.get(records.at(-1)?.id))?.firstElementChild?.focus({ preventScroll: true });
  }

  if (added.length || changed.length || removed.length || pruned) {
    ui.loadMore.hidden = !hasMore;
    ui.columns.hidden = records.length === 0;
    updateRovingFocus();
    renderEmptyState();
  }
  const news = [
    added.length ? plural(added.length, 'new request') : null,
    removed.length
      ? `${plural(removed.length, 'request')} no longer ${removed.length === 1 ? 'matches' : 'match'}`
      : null,
  ].filter(Boolean);
  if (news.length) announce(news.join(', '));
  if (events.length || removed.length || pruned) void loadSummary(gen);
  if (
    detailRecord &&
    (update.gone.includes(detailRecord.id) ||
      events.some((r) => r.id === detailRecord.id || r.trace === detailRecord.trace))
  )
    void loadRelated(detailRecord, { quiet: true });
  if (filters.trace && events.some((r) => r.trace === filters.trace))
    void loadTraceBanner(gen, { quiet: true });
}

async function poll() {
  if (!live || polling) return;
  if (document.hidden) return schedulePoll();
  if (lastStatus !== 'ok') return reload({ quiet: records.length > 0 });
  polling = true;
  const gen = generation;
  const params = filterParams();
  params.set('after', String(records[0]?.id ?? 0));
  params.set('limit', String(POLL_LIMIT));
  const watch = pending.take();
  if (watch.length) params.set('watch', watch.join(','));
  try {
    const update = await getJson('/api/updates', params);
    if (gen !== generation) return;
    setConnection(true);
    if (update.hasMore) {
      // Too many new rows to splice in; start again from the newest page.
      polling = false;
      return reload({ quiet: true });
    }
    applyUpdate(update, gen);
    refreshAgo();
  } catch (error) {
    if (gen !== generation) return;
    failures += 1;
    setConnection(
      false,
      `Lost contact with the viewer (${error.message}) Retrying every ${Math.round(Math.min(MAX_POLL_MS, POLL_MS * 2 ** failures) / 1000)}s.`,
    );
  } finally {
    polling = false;
    if (gen === generation) schedulePoll();
  }
}

function setLive(on, { start = false } = {}) {
  live = on;
  ui.live.setAttribute('aria-pressed', String(on));
  ui.live.setAttribute(
    'aria-label',
    on ? 'Live updates on. Press to pause.' : 'Live updates paused. Press to resume.',
  );
  ui.liveLabel.textContent = ui.live.classList.contains('offline')
    ? 'Offline'
    : on
      ? 'Live'
      : 'Paused';
  if (start) return;
  if (on) void poll();
  else window.clearTimeout(pollTimer);
  if (!records.length && ui.state.classList.contains('empty')) renderEmptyState();
}

async function loadMeta() {
  try {
    meta = await getJson('/api/meta');
  } catch {
    return;
  }
  ui.demo.hidden = !meta.demo;
  const local = location.protocol === 'http:';
  if (local ? meta.demo || meta.playground : meta.demo && meta.playground) {
    const link = new URL('/', location.origin);
    if (local) link.hostname = '127.0.0.1';
    link.port = meta.demo ? '4665' : '4666';
    $('playground').href = link.href;
    $('playground').hidden = false;
  }
  ui.subtitle.textContent = meta.demo
    ? 'Simulated requests · no external connections'
    : 'Outbound traffic through the network gate · read-only';
  const current = ui.provider.value;
  const options = [
    h('option', { value: '', text: 'All providers' }),
    h('option', { value: NONE, text: 'No provider' }),
    ...meta.providers.map((p) => h('option', { value: p, text: p })),
  ];
  ui.provider.replaceChildren(...options);
  ensureProviderOption(current);
  ui.provider.value = current;
  ui.destinations.replaceChildren(...meta.destinations.map((d) => h('option', { value: d })));
  if (!records.length) renderEmptyState();
}

function ensureProviderOption(value) {
  if (!value || [...ui.provider.options].some((o) => o.value === value)) return;
  ui.provider.append(h('option', { value, text: value }));
}

// ---------------------------------------------------------------------------------------------
// Trace banner and detail panel

async function loadTraceBanner(gen, { quiet = false } = {}) {
  const trace = filters.trace;
  ui.traceTitle.textContent = trace;
  if (!quiet) ui.traceStats.textContent = 'Loading trace…';
  try {
    const result = await getJson(`/api/traces/${encodeURIComponent(trace)}`);
    if (gen !== generation || trace !== filters.trace) return;
    const list = result.records;
    if (!list.length) {
      ui.traceStats.textContent = 'No attempts found for this trace.';
      return;
    }
    const start = list[0].time;
    const end = Math.max(...list.map((r) => r.time + r.durationMs));
    const providers = [...new Set(list.map((r) => r.provider).filter(Boolean))];
    const components = [...new Set(list.map((r) => r.component))];
    const counts = ['allowed', 'blocked', 'failed']
      .map((d) => [d, list.filter((r) => r.decision === d).length])
      .filter(([, n]) => n)
      .map(([d, n]) => `${n} ${d}`);
    ui.traceStats.textContent = [
      `${plural(list.length, 'attempt')}${result.truncated ? '+' : ''} over ${fmtDuration(end - start)}`,
      counts.join(', '),
      components.join(', '),
      providers.length ? `via ${providers.join(', ')}` : null,
      `started ${fmtFull(start)}`,
    ]
      .filter(Boolean)
      .join(' · ');
  } catch (error) {
    if (gen === generation && !quiet)
      ui.traceStats.textContent = `Couldn’t load trace: ${error.message}`;
  }
}

function field(label, value, { mono = false, empty = 'None recorded' } = {}) {
  const missing = value === null || value === undefined || value === '';
  return [
    h('dt', { text: label }),
    h('dd', { class: missing ? 'empty' : mono ? 'mono' : null, text: missing ? empty : value }),
  ];
}

function renderDetail(r) {
  detailRecord = r;
  const nextBadge = badge(r.decision);
  nextBadge.id = 'detail-badge';
  ui.detailBadge.replaceWith(nextBadge);
  ui.detailBadge = nextBadge;
  ui.detailTitle.textContent = r.operation || 'Request';
  ui.detailTime.textContent = `${fmtFull(r.time)} · ${fmtAgo(r.time)}`;
  ui.detailReason.className = `callout ${r.decision}`;
  ui.detailReasonLabel.textContent = REASON_LABEL[r.decision] ?? 'Reason';
  ui.detailReasonText.textContent = r.reason || 'No reason was recorded.';
  ui.detailMethod.textContent = r.method;
  ui.detailDestination.textContent = r.destination;
  ui.detailFields.replaceChildren(
    ...field('Status', r.status === null ? null : String(r.status), {
      empty: r.decision === 'blocked' ? 'Not sent' : 'No response',
    }),
    ...field('Duration', fmtDuration(r.durationMs)),
    ...field('Sent', fmtBytes(r.bytesOut)),
    ...field('Received', fmtBytes(r.bytesIn)),
    ...field('Component', r.component),
    ...field('Provider', r.provider),
    ...field('Model', r.model, { mono: true }),
    ...field('URL source', r.source, { mono: true, empty: 'Not applicable' }),
    ...field('Record', `#${r.id}`, { mono: true }),
  );
  const statusNode = ui.detailFields.querySelector('dd');
  if (statusNode && r.status !== null) statusNode.classList.add(statusClass(r.status));
  ui.detailTraceId.textContent = r.trace;
  ui.detailTrace.disabled = filters.trace === r.trace;
  ui.detailTrace.textContent =
    filters.trace === r.trace ? 'Timeline shows this trace' : 'Filter timeline to trace';
}

/** Loads the detail record and its trace. A quiet refresh keeps the current view until it lands. */
async function loadRelated(r, { quiet = false } = {}) {
  if (!quiet)
    ui.related.replaceChildren(
      h('p', { class: 'related-note', text: 'Loading related attempts…' }),
    );
  try {
    const result = await getJson(`/api/records/${r.id}`);
    if (detailRecord?.id !== r.id) return;
    pending.note([result.record, ...result.related.records]);
    // Re-rendering unchanged fields would drop a text selection in the panel.
    if (!quiet || !sameState(detailRecord, result.record)) renderDetail(result.record);
    const step = ui.related.contains(document.activeElement)
      ? document.activeElement.closest('.step[data-id]')?.dataset.id
      : undefined;
    renderRelated(result.record, result.related);
    if (step) ui.related.querySelector(`.step[data-id="${step}"]`)?.focus({ preventScroll: true });
  } catch (error) {
    if (detailRecord?.id !== r.id || (quiet && error.status !== 404)) return;
    const text =
      error.status === 404
        ? 'This request is no longer in the audit log.'
        : `Couldn’t load related attempts: ${error.message}`;
    ui.related.replaceChildren(h('p', { class: 'related-note', text }));
  }
}

function renderRelated(current, { records: list, truncated }) {
  if (list.length <= 1) {
    ui.related.replaceChildren(
      h('p', { class: 'related-note', text: 'No other attempts share this trace.' }),
    );
    return;
  }
  const start = Math.min(...list.map((r) => r.time));
  const end = Math.max(...list.map((r) => r.time + Math.max(0, r.durationMs)));
  const span = Math.max(1, end - start);
  const items = list.map((r) => {
    const bar = h('span', { class: r.decision });
    bar.style.left = `${((r.time - start) / span) * 100}%`;
    bar.style.width = `${Math.max(0, r.durationMs / span) * 100}%`;
    const offset = r.time - start;
    return h(
      'li',
      {},
      h(
        'button',
        {
          type: 'button',
          class: 'step',
          'data-id': r.id,
          'aria-current': r.id === current.id ? 'true' : 'false',
          'aria-label': `${rowLabel(r)}, starts ${fmtDuration(offset)} into the trace`,
        },
        h(
          'span',
          { class: 'step-label' },
          h(
            'span',
            { class: 'step-title' },
            h('span', { class: `glyph ${r.decision}`, 'aria-hidden': 'true' }),
            h('span', { text: r.operation }),
          ),
          h('span', {
            class: 'step-sub',
            text: `+${fmtDuration(offset)} · ${r.method} ${r.destination}`,
          }),
        ),
        h('span', { class: 'track', 'aria-hidden': 'true' }, bar),
      ),
    );
  });
  ui.related.replaceChildren(
    h('p', {
      class: 'related-note',
      text: `${plural(list.length, 'attempt')}${truncated ? '+' : ''} over ${fmtDuration(end - start)}${truncated ? ' (showing the first 500)' : ''}`,
    }),
    h('ol', { class: 'waterfall' }, ...items),
  );
}

function setOverlay(open) {
  const overlay = open && overlayQuery.matches;
  for (const node of [ui.topbar, ui.form, ui.traceBanner, ui.timelinePanel, ui.skip])
    node.inert = overlay;
  if (overlay) {
    ui.detail.setAttribute('role', 'dialog');
    ui.detail.setAttribute('aria-modal', 'true');
    if (!scrim) {
      scrim = h('div', { class: 'scrim', 'aria-hidden': 'true' });
      scrim.addEventListener('click', closeDetail);
      document.body.append(scrim);
    }
    document.body.style.overflow = 'hidden';
  } else {
    ui.detail.removeAttribute('role');
    ui.detail.removeAttribute('aria-modal');
    scrim?.remove();
    scrim = null;
    document.body.style.overflow = '';
  }
}

function markSelected() {
  for (const node of document.querySelectorAll('.row[aria-current="true"]'))
    node.setAttribute('aria-current', 'false');
  rowsById.get(selectedId)?.firstElementChild?.setAttribute('aria-current', 'true');
  updateRovingFocus();
}

function openDetail(id, { focus = true } = {}) {
  const known = records.find((r) => r.id === id);
  if (!ui.detail.contains(document.activeElement)) returnFocus = document.activeElement;
  selectedId = id;
  writeUrl();
  markSelected();
  ui.detail.hidden = false;
  ui.layout.classList.add('has-detail');
  setOverlay(true);
  if (known) renderDetail(known);
  else {
    detailRecord = { id };
    ui.detailTitle.textContent = 'Loading request…';
    ui.detailTime.textContent = '';
    ui.detailFields.replaceChildren();
  }
  void loadRelated(known ?? { id });
  // A modal overlay must hold focus; the side panel only takes it when asked.
  if (focus || overlayQuery.matches) ui.detailTitle.focus({ preventScroll: !overlayQuery.matches });
}

function closeDetail() {
  selectedId = null;
  detailRecord = null;
  ui.detail.hidden = true;
  ui.layout.classList.remove('has-detail');
  setOverlay(false);
  writeUrl();
  markSelected();
  const target = returnFocus?.isConnected ? returnFocus : ui.timeline.querySelector('.row');
  returnFocus = null;
  target?.focus();
}

// ---------------------------------------------------------------------------------------------
// Events

ui.form.addEventListener('submit', (event) => event.preventDefault());

ui.q.addEventListener('input', () =>
  debounced(() => {
    filters.q = ui.q.value.trim();
    filtersChanged();
  }),
);
ui.destination.addEventListener('input', () =>
  debounced(() => {
    filters.destination = ui.destination.value.trim();
    filtersChanged();
  }),
);
ui.range.addEventListener('change', () => {
  filters.range = ui.range.value;
  if (filters.range === 'custom' && !filters.from) {
    filters.from = toLocalInput(Date.now() - RANGES['24h']);
    filters.to = '';
  }
  filtersChanged();
  if (filters.range === 'custom') ui.from.focus();
});
for (const input of [ui.from, ui.to]) {
  input.addEventListener('change', () => {
    filters.from = ui.from.value;
    filters.to = ui.to.value;
    if (filters.from && filters.to && fromLocalInput(filters.from) > fromLocalInput(filters.to)) {
      [filters.from, filters.to] = [filters.to, filters.from];
    }
    filtersChanged();
  });
}
ui.component.addEventListener('change', () => {
  filters.component = ui.component.value;
  filtersChanged();
});
ui.provider.addEventListener('change', () => {
  filters.provider = ui.provider.value;
  filtersChanged();
});
for (const chip of ui.chips) {
  chip.addEventListener('click', () => {
    const d = chip.dataset.decision;
    if (filters.decisions.has(d)) filters.decisions.delete(d);
    else filters.decisions.add(d);
    filtersChanged();
  });
}
ui.clear.addEventListener('click', clearFilters);
ui.filtersToggle.addEventListener('click', () => {
  const open = !ui.form.classList.contains('open');
  ui.form.classList.toggle('open', open);
  ui.filtersToggle.setAttribute('aria-expanded', String(open));
});
ui.traceClear.addEventListener('click', leaveTrace);
ui.live.addEventListener('click', () => setLive(!live));
ui.bannerRetry.addEventListener('click', () => {
  failures = 0;
  void reload({ quiet: true });
});
ui.loadMore.addEventListener('click', () => void loadOlder());

ui.timeline.addEventListener('click', (event) => {
  const row = event.target.closest('.row[data-id]');
  if (row) openDetail(Number(row.dataset.id));
});

ui.timeline.addEventListener('keydown', (event) => {
  const row = event.target.closest('.row[data-id]');
  if (!row) return;
  const rows = [...ui.timeline.querySelectorAll('.row[data-id]')];
  const index = rows.indexOf(row);
  let next = null;
  if (event.key === 'ArrowDown' || event.key === 'j') next = rows[index + 1];
  else if (event.key === 'ArrowUp' || event.key === 'k') next = rows[index - 1];
  else if (event.key === 'Home') next = rows[0];
  else if (event.key === 'End') next = rows.at(-1);
  else return;
  event.preventDefault();
  if (!next) return;
  for (const r of rows) r.setAttribute('tabindex', r === next ? '0' : '-1');
  next.focus();
  // On wide screens the detail panel follows keyboard focus once it is open.
  if (selectedId !== null && !overlayQuery.matches)
    openDetail(Number(next.dataset.id), { focus: false });
});

ui.related.addEventListener('click', (event) => {
  const step = event.target.closest('.step[data-id]');
  if (step) openDetail(Number(step.dataset.id));
});

ui.detailClose.addEventListener('click', closeDetail);
ui.detailTrace.addEventListener('click', () => {
  if (detailRecord?.trace) enterTrace(detailRecord.trace);
});
ui.copyTrace.addEventListener('click', async () => {
  const text = ui.detailTraceId.textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    ui.copyTrace.textContent = 'Copied';
    announce('Trace ID copied');
  } catch {
    const range = document.createRange();
    range.selectNodeContents(ui.detailTraceId);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    ui.copyTrace.textContent = 'Selected';
    announce('Trace ID selected; copy it with your keyboard');
  }
  window.setTimeout(() => (ui.copyTrace.textContent = 'Copy'), 1500);
});

document.addEventListener('keydown', (event) => {
  const typing = event.target.closest?.('input, select, textarea');
  if (event.key === '/' && !typing && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    ui.q.focus();
    ui.q.select();
  } else if (event.key === 'Escape' && !ui.detail.hidden && !typing) {
    event.preventDefault();
    closeDetail();
  }
});

overlayQuery.addEventListener('change', () => setOverlay(!ui.detail.hidden));

const phoneQuery = window.matchMedia('(max-width: 760px)');
const fullPlaceholder = ui.q.placeholder;
function fitPlaceholder() {
  ui.q.placeholder = phoneQuery.matches ? 'Search…' : fullPlaceholder;
}
phoneQuery.addEventListener('change', fitPlaceholder);
fitPlaceholder();

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && live) void poll();
});

window.setInterval(refreshAgo, 15000);
window.setInterval(() => void loadMeta(), META_MS);

// ---------------------------------------------------------------------------------------------
// Start

readUrl();
syncControls();
setLive(true, { start: true });
void loadMeta();
void reload();
if (selectedId !== null) openDetail(selectedId, { focus: false });

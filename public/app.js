const SVG_NS = 'http://www.w3.org/2000/svg';
const FETCH_TIMEOUT_MS = 15_000;
const BASE_REFRESH_MS = 60_000;
const DUE_POLL_MS = 6_000;
const DUE_WINDOW_MS = 45_000;
const POST_CHECKIN_DELAY_MS = 3_000;
const MAX_BACKOFF_MS = 120_000;
const KEEPALIVE_WINDOW_DAYS = 7;
const KEEPALIVE_WINDOW_MS = KEEPALIVE_WINDOW_DAYS * 86_400_000;
const IDLE_WARN_MS = 72 * 3_600_000;
const IDLE_STALE_MS = 120 * 3_600_000;
const MAX_HISTORY_ROWS = 10;
const ANIM_RESET_MS = 1_600;
const LIVE_NOTICE_MS = 12_000;
const THEME_STORAGE_KEY = 'keepalive-theme';
const THEME_MODES = ['auto', 'dark', 'light'];

let timezone = 'Asia/Hong_Kong';
let loading = false;
let initialized = false;
let liveCheckinCount = 0;
let lastSyncAt = 0;
let consecutiveErrors = 0;
let themeMode = 'auto';

let refreshTimer = null;
let tickTimer = null;
let noticeTimer = null;
let activeController = null;

// Strictly bounded to fixed UI slots and currently configured database instances.
const cardMap = new Map();
const lastReceiptById = new Map();
const summaryAnimTimers = new Map();

function createSvgIcon(symbolId, className) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#${symbolId}`);
  svg.appendChild(use);
  return { svg, use };
}

function providerMeta(type) {
  if (type === 'supabase') return { icon: 'icon-supabase', cls: 'is-supabase' };
  if (type === 'oracle' || type === 'oracle_adb' || type === 'adb') return { icon: 'icon-oracle', cls: 'is-oracle' };
  if (type === 'mysql') return { icon: 'icon-mysql', cls: 'is-mysql' };
  return { icon: 'icon-db', cls: '' };
}

function formatTime(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return '-';
  const opts = { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  try {
    return d.toLocaleString([], { timeZone: timezone, ...opts }).replace(', ', ' ');
  } catch {
    try {
      return d.toLocaleString([], { timeZone: 'UTC', ...opts }).replace(', ', ' ');
    } catch {
      return d.toISOString();
    }
  }
}

function formatClock(nowMs) {
  const d = new Date(nowMs);
  const opts = { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
  try {
    return d.toLocaleTimeString([], { timeZone: timezone, ...opts });
  } catch {
    try {
      return d.toLocaleTimeString([], { timeZone: 'UTC', ...opts });
    } catch {
      return d.toISOString().slice(11, 19);
    }
  }
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, '0')}m`;
  if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
  return `${secs}s`;
}

function loadThemePreference() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved && THEME_MODES.includes(saved)) return saved;
  } catch {}
  return 'auto';
}

function applyTheme(mode) {
  themeMode = THEME_MODES.includes(mode) ? mode : 'auto';
  const root = document.documentElement;
  if (themeMode === 'auto') {
    root.removeAttribute('data-theme');
  } else {
    root.setAttribute('data-theme', themeMode);
  }
  const btn = document.getElementById('themeBtn');
  const iconUse = document.getElementById('themeIconUse');
  const label = themeMode === 'auto' ? 'Auto' : themeMode === 'dark' ? 'Dark' : 'Light';
  if (btn) btn.title = `Theme: ${label}`;
  if (iconUse) iconUse.setAttribute('href', `#icon-theme-${themeMode}`);
  try {
    if (themeMode === 'auto') localStorage.removeItem(THEME_STORAGE_KEY);
    else localStorage.setItem(THEME_STORAGE_KEY, themeMode);
  } catch {}
}

function setLiveDot(state) {
  const dot = document.getElementById('liveChip');
  if (!dot) return;
  dot.classList.remove('is-live', 'is-warn', 'is-err');
  if (state) dot.classList.add(state);
}

function setNotice(text, isOk) {
  const bar = document.getElementById('noticeBar');
  const notice = document.getElementById('notice');
  if (!bar || !notice) return;
  if (noticeTimer !== null) {
    clearTimeout(noticeTimer);
    noticeTimer = null;
  }
  notice.textContent = text;
  bar.classList.toggle('is-hidden', !text);
  bar.classList.toggle('notice-ok', Boolean(isOk));
  if (isOk && text) {
    noticeTimer = setTimeout(() => {
      noticeTimer = null;
      if (bar.classList.contains('notice-ok')) {
        notice.textContent = '';
        bar.classList.add('is-hidden');
        bar.classList.remove('notice-ok');
      }
    }, LIVE_NOTICE_MS);
  }
}

function pulseSummary(el) {
  if (!el || !el.id) return;
  const prev = summaryAnimTimers.get(el.id);
  if (prev !== undefined) clearTimeout(prev);
  el.classList.remove('num-bump');
  void el.offsetWidth;
  el.classList.add('num-bump');
  summaryAnimTimers.set(el.id, setTimeout(() => {
    summaryAnimTimers.delete(el.id);
    el.classList.remove('num-bump');
  }, ANIM_RESET_MS));
}

function createCard(id) {
  const card = document.createElement('article');
  card.className = 'card';

  const header = document.createElement('div');
  header.className = 'card-header';

  const identity = document.createElement('div');
  identity.className = 'card-identity';

  const iconBox = document.createElement('span');
  iconBox.className = 'provider-glyph';
  const iconGraphic = createSvgIcon('icon-db', 'icon-md');
  iconBox.appendChild(iconGraphic.svg);

  const titleGroup = document.createElement('div');
  titleGroup.className = 'card-title-group';

  const nameEl = document.createElement('h2');
  nameEl.className = 'card-title';

  const metaEl = document.createElement('span');
  metaEl.className = 'card-meta';

  titleGroup.append(nameEl, metaEl);
  identity.append(iconBox, titleGroup);

  const statusLabel = document.createElement('div');
  statusLabel.className = 'status-label';
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');
  const statusText = document.createElement('span');
  statusLabel.append(dot, statusText);
  header.append(identity, statusLabel);

  const metricsRow = document.createElement('div');
  metricsRow.className = 'metrics-row';

  const lastCol = document.createElement('div');
  lastCol.className = 'metric-block';
  const lastLabel = document.createElement('div');
  lastLabel.className = 'metric-label';
  lastLabel.textContent = 'Last check-in';
  const lastPrimary = document.createElement('div');
  lastPrimary.className = 'metric-primary';
  const lastExact = document.createElement('div');
  lastExact.className = 'metric-exact';
  lastCol.append(lastLabel, lastPrimary, lastExact);

  const nextCol = document.createElement('div');
  nextCol.className = 'metric-block';
  const nextLabel = document.createElement('div');
  nextLabel.className = 'metric-label';
  nextLabel.textContent = 'Next scheduled';
  const nextPrimary = document.createElement('div');
  nextPrimary.className = 'metric-primary';
  const nextExact = document.createElement('div');
  nextExact.className = 'metric-exact';
  nextCol.append(nextLabel, nextPrimary, nextExact);
  metricsRow.append(lastCol, nextCol);

  const bufferWrap = document.createElement('div');
  bufferWrap.className = 'buffer-wrap';
  const bufferHead = document.createElement('div');
  bufferHead.className = 'buffer-head';
  const bufferLabel = document.createElement('span');
  bufferLabel.className = 'buffer-label';
  bufferLabel.textContent = '7d window';
  const bufferVal = document.createElement('span');
  bufferVal.className = 'buffer-val';
  bufferHead.append(bufferLabel, bufferVal);

  const bufferSegmentsEl = document.createElement('div');
  bufferSegmentsEl.className = 'buffer-segments';
  bufferSegmentsEl.setAttribute('aria-hidden', 'true');
  const bufferSegments = [];
  for (let i = 0; i < KEEPALIVE_WINDOW_DAYS; i++) {
    const seg = document.createElement('span');
    seg.className = 'buffer-seg';
    bufferSegmentsEl.appendChild(seg);
    bufferSegments.push(seg);
  }
  bufferWrap.append(bufferHead, bufferSegmentsEl);

  const errorEl = document.createElement('p');
  errorEl.className = 'card-error is-hidden';

  const warningEl = document.createElement('p');
  warningEl.className = 'card-warning is-hidden';

  const historySection = document.createElement('div');
  historySection.className = 'history-section';

  const historyHead = document.createElement('div');
  historyHead.className = 'history-head';
  const historyTitle = document.createElement('span');
  historyTitle.className = 'history-title';
  historyTitle.textContent = 'Recent';
  const historyCount = document.createElement('span');
  historyCount.className = 'history-count';
  historyHead.append(historyTitle, historyCount);

  const historyList = document.createElement('div');
  historyList.className = 'history-list';
  const historyEmpty = document.createElement('div');
  historyEmpty.className = 'history-empty is-hidden';
  historyEmpty.textContent = 'No check-in history yet';
  historyList.appendChild(historyEmpty);

  const historyRows = [];
  for (let i = 0; i < MAX_HISTORY_ROWS; i++) {
    const row = document.createElement('div');
    row.className = 'history-item is-hidden';
    const left = document.createElement('span');
    left.className = 'history-left';
    const markEl = document.createElement('span');
    markEl.className = 'history-mark';
    markEl.setAttribute('aria-hidden', 'true');
    const timeEl = document.createElement('span');
    timeEl.className = 'history-time';
    left.append(markEl, timeEl);
    const stEl = document.createElement('span');
    stEl.className = 'history-status is-hidden';
    row.append(left, stEl);
    historyList.appendChild(row);
    historyRows.push({ row, markEl, timeEl, stEl });
  }
  historySection.append(historyHead, historyList);

  card.append(header, metricsRow, bufferWrap, errorEl, warningEl, historySection);

  return {
    id,
    name: id,
    card,
    iconBox,
    iconUse: iconGraphic.use,
    nameEl,
    metaEl,
    statusLabel,
    statusText,
    lastPrimary,
    lastExact,
    nextPrimary,
    nextExact,
    bufferVal,
    bufferSegments,
    errorEl,
    warningEl,
    historyCount,
    historyEmpty,
    historyRows,
    lastPingMs: NaN,
    nextTimeMs: NaN,
    nextTimeIso: '',
    animTimer: null,
  };
}

function triggerCardHighlight(ref) {
  if (ref.animTimer !== null) {
    clearTimeout(ref.animTimer);
    ref.animTimer = null;
  }
  const topRow = ref.historyRows[0]?.row;
  ref.card.classList.remove('card-updated');
  ref.lastPrimary.classList.remove('num-bump');
  if (topRow) topRow.classList.remove('history-item-new');
  void ref.card.offsetWidth;
  ref.card.classList.add('card-updated');
  ref.lastPrimary.classList.add('num-bump');
  if (topRow) topRow.classList.add('history-item-new');
  ref.animTimer = setTimeout(() => {
    ref.animTimer = null;
    ref.card.classList.remove('card-updated');
    ref.lastPrimary.classList.remove('num-bump');
    if (topRow) topRow.classList.remove('history-item-new');
  }, ANIM_RESET_MS);
}

function evaluateHealth(inst, now) {
  if (inst.error || inst.last_status === 'FAILED') {
    return { level: 'failed', label: 'Error' };
  }
  if (inst.last_status === 'EMPTY') {
    return { level: 'failed', label: 'Empty' };
  }
  const latestMs = inst.history?.[0] ? Date.parse(inst.history[0].ping_time) : NaN;
  if (Number.isFinite(latestMs)) {
    const idleMs = now - latestMs;
    if (idleMs >= IDLE_STALE_MS) return { level: 'failed', label: 'Stale' };
    if (idleMs >= IDLE_WARN_MS) return { level: 'warning', label: 'Idle' };
  }
  if (inst.schedule_issue) {
    return { level: 'warning', label: 'Warn' };
  }
  if (inst.last_status === 'SUCCESS') {
    return { level: 'success', label: 'Active' };
  }
  return { level: 'failed', label: 'Error' };
}

function formatIssue(issue) {
  if (!issue) return '';
  const at = formatTime(issue.at);
  if (issue.retention_error) return `Cleanup issue (${at}): ${issue.retention_error}`;
  if (issue.error) return `Schedule retry (${at}): ${issue.error}`;
  return '';
}

function updateKeepaliveBuffer(ref, now) {
  if (!Number.isFinite(ref.lastPingMs)) {
    ref.bufferVal.textContent = '-';
    ref.bufferVal.className = 'buffer-val';
    for (const seg of ref.bufferSegments) seg.className = 'buffer-seg';
    return;
  }
  const idleMs = Math.max(0, now - ref.lastPingMs);
  const remainMs = Math.max(0, KEEPALIVE_WINDOW_MS - idleMs);
  const remainDays = remainMs / 86_400_000;
  const filled = remainMs === 0 ? 0 : Math.min(KEEPALIVE_WINDOW_DAYS, Math.max(1, Math.ceil(remainDays)));
  const tone = idleMs >= IDLE_STALE_MS ? 'err' : idleMs >= IDLE_WARN_MS ? 'warn' : '';
  const segClass = tone === 'err' ? 'buffer-seg seg-err' : tone === 'warn' ? 'buffer-seg seg-warn' : 'buffer-seg seg-ok';

  ref.bufferVal.textContent = remainMs > 0 ? `${remainDays.toFixed(1)}d left` : 'Overdue';
  ref.bufferVal.className = tone ? `buffer-val ${tone}` : 'buffer-val';
  for (let i = 0; i < KEEPALIVE_WINDOW_DAYS; i++) {
    ref.bufferSegments[i].className = i < filled ? segClass : 'buffer-seg';
  }
}

function updateRelativeTimes() {
  const now = Date.now();
  const clockEl = document.getElementById('liveClock');
  if (clockEl) clockEl.textContent = formatClock(now);

  const lastSyncEl = document.getElementById('lastSync');
  if (lastSyncEl && lastSyncAt > 0) {
    lastSyncEl.textContent = `${formatDuration(now - lastSyncAt)} ago`;
  }

  let soonest = null;
  for (const ref of cardMap.values()) {
    if (Number.isFinite(ref.lastPingMs)) {
      ref.lastPrimary.textContent = `${formatDuration(now - ref.lastPingMs)} ago`;
    } else {
      ref.lastPrimary.textContent = '-';
    }
    updateKeepaliveBuffer(ref, now);

    if (Number.isFinite(ref.nextTimeMs)) {
      const diff = ref.nextTimeMs - now;
      if (diff <= 0) {
        ref.nextPrimary.textContent = 'Due now';
        ref.nextPrimary.classList.add('due-now');
      } else {
        ref.nextPrimary.textContent = `in ${formatDuration(diff)}`;
        ref.nextPrimary.classList.remove('due-now');
      }
      if (!soonest || ref.nextTimeMs < soonest.nextTimeMs) soonest = ref;
    } else {
      ref.nextPrimary.textContent = '-';
      ref.nextPrimary.classList.remove('due-now');
    }
  }

  const nextSummaryEl = document.getElementById('nextUpSummary');
  if (nextSummaryEl) {
    if (soonest) {
      const diff = soonest.nextTimeMs - now;
      if (diff <= 0) {
        nextSummaryEl.textContent = `Next: ${soonest.name} due now`;
        nextSummaryEl.classList.add('due-now');
      } else {
        nextSummaryEl.textContent = `Next: ${soonest.name} in ${formatDuration(diff)}`;
        nextSummaryEl.classList.remove('due-now');
      }
      nextSummaryEl.title = formatTime(soonest.nextTimeIso);
    } else if (initialized) {
      nextSummaryEl.textContent = 'Next: -';
      nextSummaryEl.classList.remove('due-now');
    }
  }
}

function render(data) {
  const now = Date.now();
  timezone = data.timezone || 'Asia/Hong_Kong';
  lastSyncAt = now;

  const total = data.instances.length;
  const tzCodeEl = document.getElementById('tzCode');
  const clockMetaEl = document.getElementById('clockMeta');
  if (tzCodeEl) tzCodeEl.textContent = timezone === 'Asia/Hong_Kong' ? 'HKT' : timezone;
  if (clockMetaEl) clockMetaEl.title = timezone === 'Asia/Hong_Kong' ? 'Hong Kong (UTC+8)' : timezone;

  const grid = document.getElementById('grid');
  const loadingState = document.getElementById('loadingState');
  if (loadingState) loadingState.remove();

  let healthy = 0;
  let hasWarning = false;
  const seenIds = new Set();
  const newlyCheckedIn = [];

  data.instances.forEach((inst, index) => {
    seenIds.add(inst.id);
    const health = evaluateHealth(inst, now);
    if (health.level === 'success') healthy++;
    else if (health.level === 'warning') hasWarning = true;

    let ref = cardMap.get(inst.id);
    if (!ref) {
      ref = createCard(inst.id);
      cardMap.set(inst.id, ref);
    }
    if (grid.children[index] !== ref.card) {
      grid.insertBefore(ref.card, grid.children[index] ?? null);
    }

    const latest = inst.history?.[0];
    const receiptKey = latest ? `${latest.id}|${latest.ping_time}` : '';
    const prevKey = lastReceiptById.get(inst.id);
    const isNewCheckin = initialized && prevKey !== undefined && receiptKey !== '' && receiptKey !== prevKey;
    lastReceiptById.set(inst.id, receiptKey);

    const provider = providerMeta(inst.type);
    ref.iconBox.className = provider.cls ? `provider-glyph ${provider.cls}` : 'provider-glyph';
    ref.iconUse.setAttribute('href', `#${provider.icon}`);

    ref.name = String(inst.name ?? inst.id ?? '');
    ref.nameEl.textContent = ref.name;
    const typeLabel = String(inst.type ?? '').toUpperCase();
    const regionLabel = inst.region ? String(inst.region) : '';
    ref.metaEl.textContent = regionLabel ? `${typeLabel} · ${regionLabel}` : typeLabel;

    ref.statusLabel.className = `status-label ${health.level}`;
    ref.statusText.textContent = health.label;

    ref.lastPingMs = latest ? Date.parse(latest.ping_time) : NaN;
    ref.nextTimeIso = inst.next_time ? String(inst.next_time) : '';
    ref.nextTimeMs = inst.next_time ? Date.parse(inst.next_time) : NaN;
    ref.lastExact.textContent = latest ? formatTime(latest.ping_time) : '-';
    ref.nextExact.textContent = inst.next_time ? formatTime(inst.next_time) : 'Calculating...';

    if (inst.error) {
      ref.errorEl.textContent = String(inst.error);
      ref.errorEl.classList.remove('is-hidden');
    } else {
      ref.errorEl.textContent = '';
      ref.errorEl.classList.add('is-hidden');
    }

    const issueText = formatIssue(inst.schedule_issue);
    if (issueText) {
      ref.warningEl.textContent = issueText;
      ref.warningEl.classList.remove('is-hidden');
    } else {
      ref.warningEl.textContent = '';
      ref.warningEl.classList.add('is-hidden');
    }

    const history = Array.isArray(inst.history) ? inst.history.slice(0, MAX_HISTORY_ROWS) : [];
    ref.historyCount.textContent = `${history.length} recent`;
    ref.historyEmpty.classList.toggle('is-hidden', history.length > 0);
    for (let i = 0; i < MAX_HISTORY_ROWS; i++) {
      const slot = ref.historyRows[i];
      const item = history[i];
      if (!item) {
        slot.row.classList.add('is-hidden');
      } else {
        slot.row.classList.remove('is-hidden');
        slot.timeEl.textContent = formatTime(item.ping_time);
        const ok = item.status === 'SUCCESS';
        slot.markEl.className = `history-mark ${ok ? 'ok' : 'err'}`;
        if (ok) {
          slot.stEl.textContent = '';
          slot.stEl.className = 'history-status is-hidden';
        } else {
          slot.stEl.textContent = String(item.status ?? 'ERR');
          slot.stEl.className = 'history-status err';
        }
      }
    }

    if (isNewCheckin) {
      newlyCheckedIn.push(ref.name);
      triggerCardHighlight(ref);
    }
  });

  // Prune any instances removed from configuration so memory never grows.
  for (const [id, ref] of cardMap.entries()) {
    if (!seenIds.has(id)) {
      if (ref.animTimer !== null) clearTimeout(ref.animTimer);
      ref.card.remove();
      cardMap.delete(id);
      lastReceiptById.delete(id);
    }
  }

  const healthyEl = document.getElementById('healthyCount');
  const allGood = total > 0 && healthy === total && !hasWarning;
  const allDown = healthy === 0 && !hasWarning;
  if (healthyEl) {
    const nextHealthText = `${healthy}/${total} active`;
    const changed = initialized && healthyEl.textContent !== nextHealthText;
    healthyEl.textContent = nextHealthText;
    healthyEl.classList.remove('health-ok', 'health-warn', 'health-err');
    healthyEl.classList.add(allGood ? 'health-ok' : allDown ? 'health-err' : 'health-warn');
    if (changed) pulseSummary(healthyEl);
  }
  setLiveDot(allGood ? 'is-live' : allDown ? 'is-err' : 'is-warn');

  if (newlyCheckedIn.length > 0) {
    liveCheckinCount += newlyCheckedIn.length;
    const liveEl = document.getElementById('liveCheckins');
    if (liveEl) {
      liveEl.textContent = `+${liveCheckinCount}`;
      liveEl.classList.remove('is-hidden');
      pulseSummary(liveEl);
    }
    setNotice(`Check-in recorded: ${newlyCheckedIn.join(', ')}`, true);
  }

  initialized = true;
  updateRelativeTimes();
}

function nextRefreshDelay() {
  if (consecutiveErrors > 0) {
    return Math.min(MAX_BACKOFF_MS, 30_000 * (2 ** Math.min(consecutiveErrors - 1, 2)));
  }
  const now = Date.now();
  let delay = BASE_REFRESH_MS;
  for (const ref of cardMap.values()) {
    if (!Number.isFinite(ref.nextTimeMs)) continue;
    const diff = ref.nextTimeMs - now;
    if (diff > 0 && diff + POST_CHECKIN_DELAY_MS < delay) {
      delay = Math.max(DUE_POLL_MS, diff + POST_CHECKIN_DELAY_MS);
    } else if (diff <= 0 && -diff < DUE_WINDOW_MS) {
      delay = Math.min(delay, DUE_POLL_MS);
    }
  }
  return delay;
}

function scheduleNextRefresh(customDelay) {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }
  if (document.hidden) return;
  const delay = typeof customDelay === 'number' ? customDelay : nextRefreshDelay();
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    if (!document.hidden) void loadData();
  }, delay);
}

function startTicker() {
  if (tickTimer !== null || document.hidden) return;
  tickTimer = setInterval(updateRelativeTimes, 1000);
}

function stopTimers() {
  if (refreshTimer !== null) { clearTimeout(refreshTimer); refreshTimer = null; }
  if (tickTimer !== null) { clearInterval(tickTimer); tickTimer = null; }
}

function setRefreshing(active) {
  const btn = document.getElementById('refreshBtn');
  if (!btn) return;
  btn.disabled = active;
  btn.classList.toggle('is-spinning', active);
}

async function loadData() {
  if (loading) return;
  loading = true;
  setRefreshing(true);
  const controller = new AbortController();
  activeController = controller;
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch('/api/status', { signal: controller.signal });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    if (!data || !Array.isArray(data.instances)) throw new Error('Status unavailable');
    consecutiveErrors = 0;
    const notice = document.getElementById('notice');
    if (notice && notice.textContent.startsWith('Unable to refresh')) setNotice('', false);
    render(data);
  } catch (err) {
    consecutiveErrors = Math.min(consecutiveErrors + 1, 6);
    const message = err && typeof err === 'object' && err.name === 'AbortError'
      ? 'Request timed out'
      : (err instanceof Error ? err.message : String(err));
    setLiveDot('is-err');
    setNotice('Unable to refresh status: ' + message, false);
  } finally {
    clearTimeout(timeoutId);
    if (activeController === controller) activeController = null;
    loading = false;
    setRefreshing(false);
    scheduleNextRefresh();
  }
}

document.getElementById('refreshBtn')?.addEventListener('click', () => {
  if (!loading) void loadData();
});

document.getElementById('themeBtn')?.addEventListener('click', () => {
  const nextIdx = (THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length;
  applyTheme(THEME_MODES[nextIdx]);
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopTimers();
    return;
  }
  updateRelativeTimes();
  startTicker();
  if (!loading && Date.now() - lastSyncAt >= 15_000) {
    void loadData();
  } else {
    scheduleNextRefresh();
  }
});

window.addEventListener('online', () => {
  if (!document.hidden && !loading) void loadData();
});

window.addEventListener('pagehide', () => {
  stopTimers();
  if (noticeTimer !== null) { clearTimeout(noticeTimer); noticeTimer = null; }
  for (const timer of summaryAnimTimers.values()) clearTimeout(timer);
  summaryAnimTimers.clear();
  for (const ref of cardMap.values()) {
    if (ref.animTimer !== null) { clearTimeout(ref.animTimer); ref.animTimer = null; }
  }
  if (activeController) { activeController.abort(); activeController = null; }
});

// Initialize theme, live clock ticker, and initial fetch
applyTheme(loadThemePreference());
updateRelativeTimes();
startTicker();
void loadData();

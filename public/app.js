(() => {
  'use strict';

  const DEFAULT_TIMEZONE = 'Asia/Hong_Kong';
  const POLL_MS = 10000;
  const MAX_BACKOFF_MS = 60000;
  const FETCH_TIMEOUT_MS = 15000;
  const WINDOW_DAYS = 7;
  const MAX_HISTORY = 10;
  const DUE_GRACE_MS = 2500;
  const THEME_STORAGE_KEY = 'keepalive-theme';
  const THEMES = ['auto', 'dark', 'light'];

  let currentTimezone = DEFAULT_TIMEZONE;
  let lastFetchMs = 0;
  let lastInstances = [];
  let loading = false;
  let consecutiveFailures = 0;
  let pollTimer = null;
  let clockTimer = null;
  let activeController = null;
  let noticeTimer = null;
  let sessionNewCheckins = 0;
  let initialSnapshotLoaded = false;

  const latestByInstance = new Map();
  const cardMap = new Map();
  const formatterCache = new Map();

  const statusBannerEl = document.getElementById('statusBanner');
  const bannerIconUseEl = document.getElementById('bannerIconUse');
  const bannerHeadlineEl = document.getElementById('bannerHeadline');
  const healthyCountEl = document.getElementById('healthyCount');
  const liveCheckinsEl = document.getElementById('liveCheckins');
  const nextUpSummaryEl = document.getElementById('nextUpSummary');
  const clockMetaEl = document.getElementById('clockMeta');
  const tzCodeEl = document.getElementById('tzCode');
  const liveClockEl = document.getElementById('liveClock');
  const lastSyncEl = document.getElementById('lastSync');
  const noticeBarEl = document.getElementById('noticeBar');
  const noticeTextEl = document.getElementById('noticeText');
  const gridEl = document.getElementById('grid');
  const loadingStateEl = document.getElementById('loadingState');
  const themeBtn = document.getElementById('themeBtn');
  const themeIconUse = document.getElementById('themeIconUse');

  function createSvgIcon(symbolId, className) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', className);
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `#${symbolId}`);
    svg.appendChild(use);
    return svg;
  }

  function providerInfo(rawType) {
    const type = String(rawType ?? '').toLowerCase();
    if (type === 'supabase') return { symbol: 'icon-supabase', cls: 'is-supabase', engine: 'PostgreSQL' };
    if (type === 'oracle') return { symbol: 'icon-oracle', cls: 'is-oracle', engine: 'Oracle ADB' };
    if (type === 'mysql') return { symbol: 'icon-mysql', cls: 'is-mysql', engine: 'MySQL' };
    return { symbol: 'icon-db', cls: 'is-db', engine: String(rawType ?? 'Database').toUpperCase() };
  }

  function applyTheme(theme) {
    const valid = THEMES.includes(theme) ? theme : 'auto';
    if (valid === 'auto') {
      document.documentElement.removeAttribute('data-theme');
    } else {
      document.documentElement.setAttribute('data-theme', valid);
    }
    if (themeIconUse) {
      themeIconUse.setAttribute('href', `#icon-theme-${valid}`);
    }
    if (themeBtn) {
      const label = valid === 'auto' ? 'Auto' : valid === 'dark' ? 'Dark' : 'Light';
      themeBtn.title = `Theme: ${label}`;
      themeBtn.setAttribute('aria-label', `Theme: ${label} (click to switch)`);
    }
    try {
      localStorage.setItem(THEME_STORAGE_KEY, valid);
    } catch {
      // Ignore storage restrictions in private browsing.
    }
  }

  function initTheme() {
    let saved = 'auto';
    try {
      const stored = localStorage.getItem(THEME_STORAGE_KEY);
      if (stored && THEMES.includes(stored)) saved = stored;
    } catch {
      saved = 'auto';
    }
    applyTheme(saved);
  }

  function cycleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'auto';
    const next = THEMES[(THEMES.indexOf(current) + 1) % THEMES.length];
    applyTheme(next);
  }

  function resolveTimezone(candidate) {
    const tz = typeof candidate === 'string' && candidate.trim() ? candidate.trim() : DEFAULT_TIMEZONE;
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
      return tz;
    } catch {
      return DEFAULT_TIMEZONE;
    }
  }

  function getFormatter(kind, tz) {
    const key = `${kind}:${tz}`;
    let fmt = formatterCache.get(key);
    if (fmt) return fmt;
    const opts = kind === 'clock'
      ? { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
      : kind === 'short'
        ? { timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
        : kind === 'full'
          ? { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
          : { timeZone: tz, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
    fmt = new Intl.DateTimeFormat('en-US', opts);
    formatterCache.set(key, fmt);
    return fmt;
  }

  function timezoneLabel(tz) {
    if (tz === 'Asia/Hong_Kong') return 'HKT';
    if (tz === 'UTC') return 'UTC';
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date());
      return parts.find(p => p.type === 'timeZoneName')?.value || tz;
    } catch {
      return tz;
    }
  }

  function formatParts(iso, kind) {
    if (!iso) return '--';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '--';
    const parts = getFormatter(kind, currentTimezone).formatToParts(date);
    const map = {};
    for (const part of parts) map[part.type] = part.value;
    const hh = map.hour === '24' ? '00' : map.hour;
    if (kind === 'clock') return `${hh}:${map.minute}:${map.second}`;
    if (kind === 'short') return `${map.month}-${map.day} ${hh}:${map.minute}`;
    if (kind === 'full') return `${map.year}-${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`;
    return `${map.month}-${map.day} ${hh}:${map.minute}:${map.second}`;
  }

  function formatAgo(ms, compact) {
    if (!Number.isFinite(ms)) return '--';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return compact ? `${diffSec}s` : `${diffSec}s ago`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return compact ? `${mins}m` : `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) {
      if (compact) return `${hours}h`;
      return remMins > 0 ? `${hours}h ${remMins}m ago` : `${hours}h ago`;
    }
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    if (compact) return `${days}d`;
    return remHours > 0 ? `${days}d ${remHours}h ago` : `${days}d ago`;
  }

  function formatCountdown(iso, nowMs) {
    if (!iso) return { text: 'Pending', dueNow: false };
    const targetMs = Date.parse(iso);
    if (!Number.isFinite(targetMs)) return { text: '--', dueNow: false };
    const diffMs = targetMs - nowMs;
    if (diffMs <= DUE_GRACE_MS) return { text: 'Due now', dueNow: true };
    const totalSec = Math.ceil(diffMs / 1000);
    if (totalSec < 60) return { text: `in ${totalSec}s`, dueNow: false };
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins < 60) return { text: mins < 10 ? `in ${mins}m ${secs}s` : `in ${mins}m`, dueNow: false };
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) return { text: remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`, dueNow: false };
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return { text: remHours > 0 ? `in ${days}d ${remHours}h` : `in ${days}d`, dueNow: false };
  }

  function latestPingMs(inst) {
    const latest = Array.isArray(inst?.history) && inst.history.length > 0 ? inst.history[0] : null;
    if (!latest?.ping_time) return Number.NaN;
    return Date.parse(latest.ping_time);
  }

  function latestRecordKey(inst) {
    const latest = Array.isArray(inst?.history) && inst.history.length > 0 ? inst.history[0] : null;
    if (!latest) return '';
    return String(latest.id || latest.ping_time || '');
  }

  function instanceState(inst) {
    const history = Array.isArray(inst?.history) ? inst.history : [];
    const latest = history[0] || null;
    const latestStatus = String(latest?.status ?? '').toUpperCase();
    if (inst?.error || (latest && latestStatus !== 'SUCCESS')) return 'failed';
    if (inst?.schedule_issue) return 'warning';
    const pingMs = latestPingMs(inst);
    if (Number.isFinite(pingMs)) {
      const elapsedDays = (Date.now() - pingMs) / 86400000;
      if (elapsedDays >= WINDOW_DAYS - 1) return 'failed';
      if (elapsedDays >= WINDOW_DAYS - 2) return 'warning';
    }
    return latest ? 'success' : 'pending';
  }

  function computeWindowState(pingMs, nowMs) {
    if (!Number.isFinite(pingMs)) {
      return { text: '--', level: 'none', filled: 0 };
    }
    const elapsedDays = Math.max(0, (nowMs - pingMs) / 86400000);
    const remainingDays = Math.max(0, WINDOW_DAYS - elapsedDays);
    const filled = remainingDays <= 0 ? 0 : Math.min(WINDOW_DAYS, Math.max(1, Math.ceil(remainingDays)));
    if (remainingDays <= 0) {
      return { text: 'Expired', level: 'err', filled: 0 };
    }
    const level = remainingDays < 1 ? 'err' : remainingDays < 2 ? 'warn' : 'ok';
    const text = remainingDays < 1
      ? `${Math.max(1, Math.round(remainingDays * 24))}h left`
      : `${remainingDays.toFixed(1)}d left`;
    return { text, level, filled };
  }

  function computeNextBarFilled(pingMs, nextIso, nowMs) {
    if (!nextIso) return 0;
    const nextMs = Date.parse(nextIso);
    if (!Number.isFinite(nextMs)) return 0;
    const remainingMs = nextMs - nowMs;
    if (remainingMs <= DUE_GRACE_MS) return WINDOW_DAYS;
    const spanMs = Number.isFinite(pingMs) && nextMs > pingMs ? nextMs - pingMs : 86400000;
    const ratio = Math.min(1, Math.max(0, remainingMs / spanMs));
    return Math.min(WINDOW_DAYS, Math.max(1, Math.ceil(ratio * WINDOW_DAYS)));
  }

  function triggerAnimation(el, className) {
    if (!el) return;
    el.classList.remove(className);
    void el.offsetWidth;
    el.classList.add(className);
  }

  function setNotice(message, type, autoHideMs) {
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (!message) {
      noticeBarEl.className = 'notice-bar is-hidden';
      noticeTextEl.textContent = '';
      return;
    }
    noticeTextEl.textContent = message;
    noticeBarEl.className = type === 'ok' ? 'notice-bar notice-ok' : 'notice-bar';
    if (autoHideMs > 0) {
      noticeTimer = setTimeout(() => {
        noticeBarEl.className = 'notice-bar is-hidden';
        noticeTimer = null;
      }, autoHideMs);
    }
  }

  function updateGlobalBanner(instances, nowMs) {
    const total = instances.length;
    let okCount = 0;
    let warnCount = 0;
    let errCount = 0;
    let nearest = null;
    let nearestMs = Number.POSITIVE_INFINITY;

    for (const inst of instances) {
      const state = instanceState(inst);
      if (state === 'success') okCount++;
      else if (state === 'warning') warnCount++;
      else if (state === 'failed') errCount++;

      if (inst?.next_time) {
        const ms = Date.parse(inst.next_time);
        if (Number.isFinite(ms) && ms < nearestMs) {
          nearestMs = ms;
          nearest = inst;
        }
      }
    }

    const bannerState = total === 0
      ? 'is-loading'
      : errCount > 0
        ? 'is-err'
        : warnCount > 0
          ? 'is-warn'
          : okCount === total
            ? 'is-ok'
            : 'is-warn';

    statusBannerEl.className = `status-banner ${bannerState}`;
    bannerIconUseEl.setAttribute(
      'href',
      bannerState === 'is-err'
        ? '#icon-status-err'
        : bannerState === 'is-warn'
          ? '#icon-status-warn'
          : '#icon-status-ok'
    );

    bannerHeadlineEl.textContent = total === 0
      ? 'No Monitors Configured'
      : errCount > 0
        ? `${errCount} Monitor${errCount > 1 ? 's' : ''} Experiencing Outage`
        : warnCount > 0
          ? 'Degraded Performance'
          : 'All Systems Operational';

    healthyCountEl.textContent = `${okCount} / ${total} UP`;
    healthyCountEl.className = `uptime-chip ${
      bannerState === 'is-ok' ? 'health-ok' : bannerState === 'is-err' ? 'health-err' : 'health-warn'
    }`;

    if (sessionNewCheckins > 0) {
      liveCheckinsEl.textContent = `+${sessionNewCheckins}`;
      liveCheckinsEl.classList.remove('is-hidden');
    } else {
      liveCheckinsEl.classList.add('is-hidden');
    }

    if (nearest) {
      const cd = formatCountdown(nearest.next_time, nowMs);
      nextUpSummaryEl.textContent = `Next: ${nearest.name || nearest.id} ${cd.text} · ${formatParts(nearest.next_time, 'short')}`;
      nextUpSummaryEl.className = cd.dueNow ? 'next-schedule hide-md due-now' : 'next-schedule hide-md';
    } else {
      nextUpSummaryEl.textContent = 'Schedule pending';
      nextUpSummaryEl.className = 'next-schedule hide-md';
    }
  }

  function createCard(inst) {
    const card = document.createElement('article');
    card.className = 'card';

    // 1. Header
    const header = document.createElement('div');
    header.className = 'card-header';

    const identity = document.createElement('div');
    identity.className = 'card-identity';

    const prov = providerInfo(inst.type);
    const providerBadge = document.createElement('span');
    providerBadge.className = `provider-badge ${prov.cls}`;
    providerBadge.appendChild(createSvgIcon(prov.symbol, 'icon-md'));

    const titleGroup = document.createElement('div');
    titleGroup.className = 'card-title-group';

    const title = document.createElement('h2');
    title.className = 'card-title';

    const meta = document.createElement('span');
    meta.className = 'card-meta';

    titleGroup.append(title, meta);
    identity.append(providerBadge, titleGroup);

    const statusPill = document.createElement('span');
    statusPill.className = 'status-pill';
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');
    const statusText = document.createElement('span');
    statusPill.append(dot, statusText);

    header.append(identity, statusPill);

    // 2. Heartbeat Timeline (Uptime Kuma / Better Stack signature)
    const heartbeatSection = document.createElement('div');
    heartbeatSection.className = 'heartbeat-section';

    const heartbeatHead = document.createElement('div');
    heartbeatHead.className = 'heartbeat-head';
    const heartbeatLabel = document.createElement('span');
    heartbeatLabel.className = 'heartbeat-label';
    heartbeatLabel.textContent = 'Heartbeats';
    const heartbeatRate = document.createElement('span');
    heartbeatRate.className = 'heartbeat-rate';
    heartbeatHead.append(heartbeatLabel, heartbeatRate);

    const heartbeatBars = document.createElement('div');
    heartbeatBars.className = 'heartbeat-bars';
    heartbeatBars.setAttribute('aria-label', 'Recent check-in heartbeats');
    const barEls = [];
    for (let i = 0; i < MAX_HISTORY; i++) {
      const bar = document.createElement('div');
      bar.className = 'hb-bar';
      bar.setAttribute('role', 'img');
      bar.setAttribute('tabindex', '-1');
      heartbeatBars.appendChild(bar);
      barEls.push(bar);
    }

    const heartbeatAxis = document.createElement('div');
    heartbeatAxis.className = 'heartbeat-axis';
    const axisLeft = document.createElement('span');
    axisLeft.className = 'axis-left';
    const axisLine = document.createElement('span');
    axisLine.className = 'axis-line';
    axisLine.setAttribute('aria-hidden', 'true');
    const axisRight = document.createElement('span');
    axisRight.className = 'axis-right';
    heartbeatAxis.append(axisLeft, axisLine, axisRight);

    heartbeatSection.append(heartbeatHead, heartbeatBars, heartbeatAxis);

    // Interactive hover/focus inspection on heartbeat bars
    const inspectBar = (el) => {
      const detail = el?.dataset?.detail;
      if (!detail) return;
      axisRight.textContent = detail;
      axisRight.className = el.dataset.err === '1' ? 'axis-right is-err' : 'axis-right is-inspecting';
    };
    const restoreAxis = () => {
      axisRight.textContent = heartbeatBars.dataset.defaultRight || '';
      axisRight.className = 'axis-right';
    };
    for (const bar of barEls) {
      bar.addEventListener('mouseenter', () => inspectBar(bar));
      bar.addEventListener('focus', () => inspectBar(bar));
      bar.addEventListener('mouseleave', restoreAxis);
      bar.addEventListener('blur', restoreAxis);
    }

    // 3. Three-Column Telemetry Strip (7d Window | Last Check-in | Next Check-in)
    const telemetry = document.createElement('div');
    telemetry.className = 'telemetry-strip';

    const windowCell = document.createElement('div');
    windowCell.className = 'tel-cell';
    const windowLabel = document.createElement('span');
    windowLabel.className = 'tel-label';
    windowLabel.textContent = '7d Window';
    const windowValue = document.createElement('span');
    windowValue.className = 'tel-value';
    const windowSub = document.createElement('span');
    windowSub.className = 'tel-sub';
    windowCell.append(windowLabel, windowValue, windowSub);

    const lastCell = document.createElement('div');
    lastCell.className = 'tel-cell';
    const lastLabel = document.createElement('span');
    lastLabel.className = 'tel-label';
    lastLabel.textContent = 'Last Check-in';
    const lastValue = document.createElement('span');
    lastValue.className = 'tel-value';
    const lastSub = document.createElement('span');
    lastSub.className = 'tel-sub';
    lastCell.append(lastLabel, lastValue, lastSub);

    const nextCell = document.createElement('div');
    nextCell.className = 'tel-cell';
    const nextLabel = document.createElement('span');
    nextLabel.className = 'tel-label';
    nextLabel.textContent = 'Next Check-in';
    const nextValue = document.createElement('span');
    nextValue.className = 'tel-value';
    const nextSegsWrap = document.createElement('div');
    nextSegsWrap.className = 'window-segs';
    nextSegsWrap.setAttribute('aria-hidden', 'true');
    const nextSegs = [];
    for (let i = 0; i < WINDOW_DAYS; i++) {
      const seg = document.createElement('span');
      seg.className = 'window-seg';
      nextSegsWrap.appendChild(seg);
      nextSegs.push(seg);
    }
    nextCell.append(nextLabel, nextValue, nextSegsWrap);

    telemetry.append(windowCell, lastCell, nextCell);

    // Inline error / warning alerts
    const errorEl = document.createElement('div');
    errorEl.className = 'card-error is-hidden';

    const warningEl = document.createElement('div');
    warningEl.className = 'card-warning is-hidden';

    // 4. Compact Two-Column Recent Activity Log
    const historySection = document.createElement('div');
    historySection.className = 'history-section';

    const historyHead = document.createElement('div');
    historyHead.className = 'history-head';
    const historyTitle = document.createElement('span');
    historyTitle.className = 'history-title';
    historyTitle.textContent = 'Check-in Log';
    const historyCount = document.createElement('span');
    historyCount.className = 'history-count';
    historyHead.append(historyTitle, historyCount);

    const historyList = document.createElement('div');
    historyList.className = 'history-list';

    const historyEmpty = document.createElement('div');
    historyEmpty.className = 'history-empty is-hidden';
    historyEmpty.textContent = 'No check-in receipts yet';
    historyList.appendChild(historyEmpty);

    const historyRows = [];
    for (let i = 0; i < MAX_HISTORY; i++) {
      const item = document.createElement('div');
      item.className = 'history-item is-hidden';

      const left = document.createElement('span');
      left.className = 'history-left';
      const mark = document.createElement('span');
      mark.className = 'history-mark';
      mark.setAttribute('aria-hidden', 'true');
      const time = document.createElement('span');
      time.className = 'history-time';
      left.append(mark, time);

      const age = document.createElement('span');
      age.className = 'history-age';

      item.append(left, age);
      historyList.appendChild(item);
      historyRows.push({ item, mark, time, age });
    }

    historySection.append(historyHead, historyList);
    card.append(header, heartbeatSection, telemetry, errorEl, warningEl, historySection);

    return {
      card,
      providerBadge,
      title,
      meta,
      statusPill,
      statusText,
      heartbeatRate,
      heartbeatBars,
      barEls,
      axisLeft,
      axisRight,
      windowValue,
      windowSub,
      lastValue,
      lastSub,
      nextCell,
      nextValue,
      nextSegs,
      errorEl,
      warningEl,
      historyCount,
      historyEmpty,
      historyRows,
      lastType: String(inst.type ?? ''),
      inst: null,
    };
  }

  function updateCardDynamicTimes(refs, nowMs) {
    const inst = refs.inst;
    if (!inst) return;
    const history = Array.isArray(inst.history) ? inst.history : [];
    const pingMs = latestPingMs(inst);
    const tz = timezoneLabel(currentTimezone);

    const win = computeWindowState(pingMs, nowMs);
    refs.windowValue.textContent = win.text;
    refs.windowValue.className = win.level === 'err'
      ? 'tel-value val-err'
      : win.level === 'warn'
        ? 'tel-value val-warn'
        : 'tel-value';
    const expiryIso = Number.isFinite(pingMs) ? new Date(pingMs + WINDOW_DAYS * 86400000).toISOString() : '';
    refs.windowSub.textContent = expiryIso ? formatParts(expiryIso, 'short') : '--';
    refs.windowSub.title = expiryIso ? `${formatParts(expiryIso, 'full')} ${tz}` : '';

    refs.lastValue.textContent = Number.isFinite(pingMs) ? formatAgo(pingMs, false) : 'None';
    refs.lastSub.textContent = Number.isFinite(pingMs) ? formatParts(history[0].ping_time, 'short') : '--';
    refs.lastSub.title = Number.isFinite(pingMs) ? `${formatParts(history[0].ping_time, 'full')} ${tz}` : '';

    const cd = formatCountdown(inst.next_time, nowMs);
    refs.nextValue.textContent = cd.text;
    refs.nextValue.className = inst.next_time ? 'tel-value val-ok' : 'tel-value';
    refs.nextCell.title = inst.next_time ? `${formatParts(inst.next_time, 'full')} ${tz}` : '';
    const nextFilled = computeNextBarFilled(pingMs, inst.next_time, nowMs);
    for (let i = 0; i < WINDOW_DAYS; i++) {
      refs.nextSegs[i].className = i < nextFilled ? 'window-seg seg-ok' : 'window-seg';
    }

    const defaultRight = Number.isFinite(pingMs) ? `Latest · ${formatAgo(pingMs, false)}` : 'No data';
    refs.heartbeatBars.dataset.defaultRight = defaultRight;
    if (!refs.axisRight.classList.contains('is-inspecting') && !refs.axisRight.classList.contains('is-err')) {
      refs.axisRight.textContent = defaultRight;
    }

    const count = Math.min(history.length, MAX_HISTORY);
    for (let i = 0; i < count; i++) {
      const rec = history[i];
      const ok = String(rec?.status ?? '').toUpperCase() === 'SUCCESS';
      if (ok) {
        const recMs = Date.parse(rec.ping_time);
        refs.historyRows[i].age.textContent = Number.isFinite(recMs) ? formatAgo(recMs, true) : '';
      }
    }
  }

  function updateCard(refs, inst, isNewCheckin, nowMs) {
    refs.inst = inst;
    const history = Array.isArray(inst.history) ? inst.history : [];
    const state = instanceState(inst);
    const tz = timezoneLabel(currentTimezone);

    refs.title.textContent = inst.name || inst.id || 'Database';
    const typeLabel = String(inst.type ?? '').toUpperCase();
    const prov = providerInfo(inst.type);
    const region = inst.region ? String(inst.region).toUpperCase() : '';
    refs.meta.textContent = region ? `${region} · ${typeLabel}` : typeLabel;

    if (refs.lastType !== String(inst.type ?? '')) {
      refs.lastType = String(inst.type ?? '');
      refs.providerBadge.className = `provider-badge ${prov.cls}`;
      refs.providerBadge.replaceChildren(createSvgIcon(prov.symbol, 'icon-md'));
    }

    refs.card.classList.remove('is-ok', 'is-warn', 'is-err');
    if (state === 'success') refs.card.classList.add('is-ok');
    else if (state === 'warning') refs.card.classList.add('is-warn');
    else if (state === 'failed') refs.card.classList.add('is-err');

    refs.statusPill.className = `status-pill ${state}`;
    refs.statusText.textContent = state === 'success'
      ? 'Operational'
      : state === 'warning'
        ? 'Warning'
        : state === 'failed'
          ? 'Outage'
          : 'Pending';

    // Heartbeat bars (chronological: oldest on left -> latest on right)
    const recent = history.slice(0, MAX_HISTORY);
    const chronological = recent.slice().reverse();
    const pad = MAX_HISTORY - chronological.length;
    let okHits = 0;
    for (const r of recent) {
      if (String(r?.status ?? '').toUpperCase() === 'SUCCESS') okHits++;
    }

    if (recent.length > 0) {
      const pct = Math.round((okHits / recent.length) * 100);
      refs.heartbeatRate.textContent = `${pct}% · ${okHits}/${recent.length}`;
      refs.heartbeatRate.className = pct === 100
        ? 'heartbeat-rate rate-ok'
        : pct >= 80
          ? 'heartbeat-rate rate-warn'
          : 'heartbeat-rate rate-err';
      refs.axisLeft.textContent = formatParts(chronological[0].ping_time, 'short');
    } else {
      refs.heartbeatRate.textContent = '--';
      refs.heartbeatRate.className = 'heartbeat-rate';
      refs.axisLeft.textContent = '--';
    }

    for (let i = 0; i < MAX_HISTORY; i++) {
      const bar = refs.barEls[i];
      const rec = i >= pad ? chronological[i - pad] : null;
      if (!rec) {
        bar.className = 'hb-bar';
        bar.removeAttribute('title');
        bar.setAttribute('aria-label', 'No check-in');
        bar.setAttribute('tabindex', '-1');
        delete bar.dataset.detail;
        delete bar.dataset.err;
      } else {
        const ok = String(rec.status ?? '').toUpperCase() === 'SUCCESS';
        const isLatestBar = i === MAX_HISTORY - 1;
        bar.className = `hb-bar ${ok ? 'bar-ok' : 'bar-err'}${isLatestBar && ok ? ' bar-latest' : ''}`;
        const tsShort = formatParts(rec.ping_time, 'short');
        const tsFull = formatParts(rec.ping_time, 'full');
        const label = `${ok ? 'OK' : 'FAIL'} · ${tsFull} ${tz}`;
        bar.title = label;
        bar.setAttribute('aria-label', label);
        bar.setAttribute('tabindex', '0');
        bar.dataset.detail = `${ok ? 'OK' : 'FAIL'} · ${tsShort}`;
        bar.dataset.err = ok ? '0' : '1';
        if (isLatestBar && isNewCheckin) {
          triggerAnimation(bar, 'bar-pulse');
        }
      }
    }

    // Inline error / warning alerts
    if (inst.error) {
      refs.errorEl.textContent = inst.error;
      refs.errorEl.classList.remove('is-hidden');
    } else {
      refs.errorEl.textContent = '';
      refs.errorEl.classList.add('is-hidden');
    }

    if (inst.schedule_issue && !inst.error) {
      refs.warningEl.textContent = inst.schedule_issue;
      refs.warningEl.classList.remove('is-hidden');
    } else {
      refs.warningEl.textContent = '';
      refs.warningEl.classList.add('is-hidden');
    }

    // Recent check-in log (newest first)
    refs.historyCount.textContent = `${recent.length} / ${MAX_HISTORY}`;
    if (recent.length === 0) {
      refs.historyEmpty.classList.remove('is-hidden');
      for (const row of refs.historyRows) {
        row.item.className = 'history-item is-hidden';
      }
    } else {
      refs.historyEmpty.classList.add('is-hidden');
      for (let i = 0; i < MAX_HISTORY; i++) {
        const row = refs.historyRows[i];
        const rec = recent[i];
        if (!rec) {
          row.item.className = 'history-item is-hidden';
          continue;
        }
        const ok = String(rec.status ?? '').toUpperCase() === 'SUCCESS';
        const recMs = Date.parse(rec.ping_time);
        row.item.className = 'history-item';
        row.mark.className = `history-mark ${ok ? 'ok' : 'err'}`;
        row.time.textContent = formatParts(rec.ping_time, 'log');
        row.item.title = `${formatParts(rec.ping_time, 'full')} ${tz} · ${ok ? 'SUCCESS' : 'FAILED'}`;
        if (ok) {
          row.age.textContent = Number.isFinite(recMs) ? formatAgo(recMs, true) : '';
          row.age.className = 'history-age';
        } else {
          row.age.textContent = 'FAIL';
          row.age.className = 'history-age err';
        }
      }
    }

    updateCardDynamicTimes(refs, nowMs);

    if (isNewCheckin) {
      triggerAnimation(refs.card, 'card-updated');
      if (recent.length > 0) {
        triggerAnimation(refs.historyRows[0].item, 'history-item-new');
      }
      triggerAnimation(refs.lastValue, 'num-bump');
    }
  }

  function renderInstances(instances) {
    if (loadingStateEl && loadingStateEl.parentNode === gridEl) {
      loadingStateEl.remove();
    }

    const nowMs = Date.now();
    const seenIds = new Set();
    const updatedNames = [];

    for (const inst of instances) {
      const id = String(inst?.id ?? '');
      if (!id) continue;
      seenIds.add(id);

      const newKey = latestRecordKey(inst);
      const prevKey = latestByInstance.get(id);
      const isNewCheckin = initialSnapshotLoaded && prevKey !== undefined && newKey !== '' && newKey !== prevKey;
      if (isNewCheckin) {
        sessionNewCheckins += 1;
        updatedNames.push(inst.name || id);
      }
      latestByInstance.set(id, newKey);

      let refs = cardMap.get(id);
      if (!refs) {
        refs = createCard(inst);
        cardMap.set(id, refs);
        gridEl.appendChild(refs.card);
      }
      updateCard(refs, inst, isNewCheckin, nowMs);
    }

    for (const [id, refs] of cardMap.entries()) {
      if (!seenIds.has(id)) {
        refs.card.remove();
        cardMap.delete(id);
        latestByInstance.delete(id);
      }
    }

    initialSnapshotLoaded = true;
    lastInstances = instances;
    updateGlobalBanner(instances, nowMs);

    if (updatedNames.length > 0) {
      triggerAnimation(liveCheckinsEl, 'num-bump');
      setNotice(`New check-in recorded: ${updatedNames.join(', ')}`, 'ok', 7000);
    }
  }

  function updateClockAndTimers() {
    const nowMs = Date.now();
    const tz = timezoneLabel(currentTimezone);
    tzCodeEl.textContent = tz;
    liveClockEl.textContent = formatParts(new Date(nowMs).toISOString(), 'clock');
    clockMetaEl.title = currentTimezone;

    if (lastFetchMs > 0) {
      lastSyncEl.textContent = formatAgo(lastFetchMs, false);
    }
    if (lastInstances.length > 0) {
      updateGlobalBanner(lastInstances, nowMs);
      for (const refs of cardMap.values()) {
        updateCardDynamicTimes(refs, nowMs);
      }
    }
  }

  function nextPollDelayMs() {
    if (consecutiveFailures > 0) {
      return Math.min(MAX_BACKOFF_MS, POLL_MS * (2 ** Math.min(consecutiveFailures, 3)));
    }
    const nowMs = Date.now();
    let soonestMs = Number.POSITIVE_INFINITY;
    for (const inst of lastInstances) {
      if (!inst?.next_time) continue;
      const ms = Date.parse(inst.next_time);
      if (Number.isFinite(ms) && ms < soonestMs) soonestMs = ms;
    }
    if (Number.isFinite(soonestMs)) {
      const untilDue = soonestMs - nowMs;
      if (untilDue <= 15000 && untilDue >= -45000) return 5000;
    }
    return POLL_MS;
  }

  function clearTimers() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function scheduleNextPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
    if (document.hidden) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void fetchStatus();
    }, nextPollDelayMs());
  }

  async function fetchStatus() {
    if (loading) return;
    loading = true;

    const controller = new AbortController();
    activeController = controller;
    const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);

    try {
      const response = await fetch('/api/status', {
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Status endpoint returned HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!data || !Array.isArray(data.instances)) {
        throw new Error('Invalid status payload');
      }

      currentTimezone = resolveTimezone(data.timezone);
      lastFetchMs = Date.now();
      consecutiveFailures = 0;

      if (!noticeBarEl.classList.contains('notice-ok')) {
        setNotice('', '', 0);
      }

      renderInstances(data.instances);
      updateClockAndTimers();
    } catch (error) {
      if (error && error.name === 'AbortError' && document.hidden) return;
      consecutiveFailures += 1;
      const detail = error && error.name === 'AbortError'
        ? 'Request timed out — retrying shortly'
        : 'Unable to reach /api/status — retrying shortly';
      setNotice(detail, 'err', 0);
    } finally {
      clearTimeout(timeoutId);
      if (activeController === controller) activeController = null;
      loading = false;
      scheduleNextPoll();
    }
  }

  function startLiveLoops() {
    if (!clockTimer) {
      clockTimer = setInterval(updateClockAndTimers, 1000);
    }
    updateClockAndTimers();
    void fetchStatus();
  }

  function handleVisibilityChange() {
    if (document.hidden) {
      clearTimers();
      if (activeController) {
        activeController.abort();
        activeController = null;
      }
    } else {
      startLiveLoops();
    }
  }

  function handlePageHide() {
    clearTimers();
    if (noticeTimer) {
      clearTimeout(noticeTimer);
      noticeTimer = null;
    }
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  }

  themeBtn.addEventListener('click', cycleTheme);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('online', () => {
    if (!document.hidden) void fetchStatus();
  });

  initTheme();
  startLiveLoops();
})();

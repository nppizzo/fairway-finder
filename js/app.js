/* Fairway Finder – main application. */
(function () {
  const FF = window.FF;
  const { $, $$, esc, fmtMin, fmtMoney, toast } = FF;

  /* ================= state ================= */
  const DEFAULTS = {
    center: { lat: 41.8781, lon: -87.6298, label: 'Chicago, IL' },
    date: FF.todayStr(), from: 300, to: 1260, players: 2, holes: 'any', maxPrice: 0,
    radius: 15, sort: 'time', tab: 'times', view: 'list', dealsOnly: false,
  };
  const S = Object.assign({}, DEFAULTS, FF.store.get('state', {}));
  const CFG = window.FF_CONFIG || {};
  const settings = Object.assign({ showSample: !CFG.workerUrl, feeds: [], theme: 'auto', workerUrl: CFG.workerUrl || '' }, FF.store.get('settings', {}));
  if (S.date < FF.todayStr()) S.date = FF.todayStr();
  readHash();

  let courses = [];      // nearby + saved courses (+ feed-only courses)
  let teeTimes = [];     // grouped tee times for S.date (unfiltered)
  let ttById = {};
  let weather = null;
  let meta = { live: false, sample: false, updated: null, errors: [], courseError: '', finished: false };
  let courseStatus = {};  // courseId -> covered | pending | none | error | n/a
  let loadToken = 0;
  const expanded = new Set();

  /* ================= elements ================= */
  const el = {};
  ['locForm', 'locInput', 'locBtn', 'prevDay', 'nextDay', 'dateInput', 'players', 'filtersToggle', 'filtersPanel',
    'fFrom', 'fTo', 'fHoles', 'fMax', 'fRadius', 'fSort', 'fDeals', 'savedCount', 'banner', 'loading', 'loadingText',
    'main', 'summary', 'list', 'ttDialog', 'ttBody', 'settingsDialog', 'settingsBtn', 'setSample', 'setFeeds', 'setTheme',
    'btnExport', 'btnClear', 'fileImport', 'setWorker', 'btnTestWorker', 'workerMsg'].forEach((id) => (el[id] = document.getElementById(id)));

  /* ================= URL / persistence ================= */
  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const num = (k) => (p.has(k) && isFinite(+p.get(k)) ? +p.get(k) : null);
    if (num('lat') != null && num('lon') != null) S.center = { lat: num('lat'), lon: num('lon'), label: p.get('q') || 'Shared location' };
    if (/^\d{4}-\d{2}-\d{2}$/.test(p.get('d') || '') && p.get('d') >= FF.todayStr()) S.date = p.get('d');
    if (num('from') != null) S.from = num('from');
    if (num('to') != null) S.to = num('to');
    if (num('p') != null) S.players = Math.min(4, Math.max(1, num('p')));
    if (['any', '9', '18'].includes(p.get('h'))) S.holes = p.get('h');
    if (num('max') != null) S.maxPrice = num('max');
    if (num('r') != null) S.radius = num('r');
    if (['time', 'price', 'deal', 'dist'].includes(p.get('sort'))) S.sort = p.get('sort');
  }
  function persist() {
    FF.store.set('state', S);
    const p = new URLSearchParams({
      lat: S.center.lat.toFixed(4), lon: S.center.lon.toFixed(4), q: S.center.label, d: S.date, from: S.from, to: S.to,
      p: S.players, h: S.holes, max: S.maxPrice, r: S.radius, sort: S.sort,
    });
    try { history.replaceState(null, '', '#' + p.toString()); } catch (e) {}
  }

  /* ================= theme ================= */
  function applyTheme() { document.documentElement.dataset.theme = settings.theme; }

  /* ================= map ================= */
  let map, markerLayer, centerLayer;
  const markerById = {};

  function initMap() {
    map = L.map('map', { zoomControl: true }).setView([S.center.lat, S.center.lon], 11);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    markerLayer = L.layerGroup().addTo(map);
    centerLayer = L.layerGroup().addTo(map);
    map.on('popupopen', (e) => {
      const node = e.popup.getElement();
      if (node) node.addEventListener('click', onAction);
    });
  }

  function fitMap() {
    const pts = visibleCourses().map((c) => [c.lat, c.lon]);
    pts.push([S.center.lat, S.center.lon]);
    if (pts.length > 1) map.fitBounds(pts, { padding: [30, 30], maxZoom: 13 });
    else map.setView([S.center.lat, S.center.lon], 11);
  }

  function renderMap(groups) {
    markerLayer.clearLayers();
    centerLayer.clearLayers();
    Object.keys(markerById).forEach((k) => delete markerById[k]);

    L.circle([S.center.lat, S.center.lon], { radius: S.radius * 1609.34, color: '#15803d', weight: 1, fillOpacity: 0.04, interactive: false }).addTo(centerLayer);
    L.circleMarker([S.center.lat, S.center.lon], { radius: 6, color: '#fff', weight: 2, fillColor: '#2563eb', fillOpacity: 1, interactive: false }).addTo(centerLayer);

    visibleCourses().forEach((c) => {
      const tts = groups.get(c.id) || [];
      const pinned = FF.pins.has(c.id);
      const best = tts.length ? Math.min(...tts.map((t) => t.best.price)) : null;
      const topDeal = tts.reduce((m, t) => Math.max(m, t.dealPct || 0), 0);
      const cls = pinned ? 'saved' : !tts.length ? 'none' : topDeal >= 0.15 ? 'deal' : 'best';
      const label = pinned ? '★' + (best != null ? ' ' + fmtMoney(best) : '') : best != null ? fmtMoney(best) : '–';
      const icon = L.divIcon({ className: 'ffpin-wrap', html: `<span class="ffpin ${cls}">${label}</span>`, iconSize: [0, 0] });
      const m = L.marker([c.lat, c.lon], { icon, title: c.name, riseOnHover: true, zIndexOffset: tts.length ? 100 : 0 }).addTo(markerLayer);
      m.bindPopup(() => popupHtml(c, tts), { maxWidth: 300, minWidth: 220 });
      markerById[c.id] = m;
    });
  }

  function popupHtml(c, tts) {
    const pinned = FF.pins.has(c.id);
    const sorted = tts.slice().sort((a, b) => a.min - b.min);
    const chips = sorted.slice(0, 4).map(chipHtml).join('');
    const best = tts.length ? fmtMoney(Math.min(...tts.map((t) => t.best.price))) : null;
    return `<div class="pop">
      <strong>${esc(c.name)}</strong>
      <div class="small muted">${c.dist.toFixed(1)} mi${best ? ' · from ' + best : ' · no matching times'}</div>
      ${chips ? `<div class="chips">${chips}</div>` : ''}
      <div class="pop-actions">
        <button class="btn small" data-act="pin" data-course="${esc(c.id)}">${pinned ? '★ Saved' : '☆ Save'}</button>
        ${tts.length ? `<button class="btn small primary" data-act="show" data-course="${esc(c.id)}">All ${tts.length} times</button>` : ''}
        <a class="btn small" target="_blank" rel="noopener" href="${dirUrl(c)}">Directions</a>
        ${c.website ? `<a class="btn small" target="_blank" rel="noopener" href="${esc(c.website)}">Website</a>` : ''}
      </div></div>`;
  }

  const dirUrl = (c) => `https://www.google.com/maps/dir/?api=1&destination=${c.lat},${c.lon}`;

  /* ================= data loading ================= */
  function setLoading(on, text) {
    el.loading.hidden = !on;
    if (text) el.loadingText.textContent = text;
  }

  function withDistance(list) {
    list.forEach((c) => (c.dist = FF.miles(S.center.lat, S.center.lon, c.lat, c.lon)));
    return list;
  }

  async function loadCourses() {
    const token = ++loadToken;
    setLoading(true, 'Finding courses…');
    meta.courseError = '';
    let found = [];
    try { found = await FF.geo.courses(S.center.lat, S.center.lon, S.radius); }
    catch (e) { meta.courseError = 'Could not load courses from OpenStreetMap (' + esc(e.message) + '). Showing saved courses only. <a href="#" data-act="retry">Retry</a>'; }
    if (token !== loadToken) return;
    courses = found;
    mergePinned();
    await loadTimes(true);
  }

  function mergePinned() {
    FF.pins.list().forEach((p) => { if (!courses.some((c) => c.id === p.id)) courses.push(Object.assign({}, p)); });
    withDistance(courses);
  }

  async function loadTimes(refit) {
    const token = ++loadToken;
    meta.finished = false;
    setLoading(true, 'Checking tee times…');
    try { weather = await FF.geo.weather(S.center.lat, S.center.lon, S.date); } catch (e) { weather = null; }
    if (token !== loadToken) return;
    const sun = weather ? { open: Math.ceil((weather.sunrise + 20) / 10) * 10, close: weather.sunset } : null;

    // Applies a (possibly partial) provider result. Live lookups stream in, so this runs several times per search.
    const apply = (res, final) => {
      if (token !== loadToken) return;
      res.newCourses.forEach((c) => { if (!courses.some((x) => x.id === c.id)) courses.push(c); });
      withDistance(courses);
      courseStatus = res.status || {};
      meta = Object.assign(meta, { live: res.live, sample: res.sample, updated: res.updated, errors: res.errors, finished: final });
      teeTimes = buildTeeTimes(res.slots);
      ttById = Object.fromEntries(teeTimes.map((t) => [t.id, t]));
      if (final) setLoading(false);
      else setLoading(true, `Checking live tee times… ${res.progress.done}/${res.progress.total} courses`);
      render();
      if (final && refit) fitMap();
    };

    let res;
    try { res = await FF.providers.load({ courses, date: S.date, sun, settings, onPartial: (r) => apply(r, false) }); }
    catch (e) { res = { slots: [], newCourses: [], live: false, sample: false, errors: [e.message], status: {}, progress: { done: 0, total: 0 } }; }
    apply(res, true);
  }

  function buildTeeTimes(slots) {
    const groups = new Map();
    for (const s of slots) {
      const k = `${s.courseId}|${s.min}|${s.holes}`;
      let g = groups.get(k);
      if (!g) { g = { id: k, courseId: s.courseId, date: s.date, min: s.min, holes: s.holes, offers: [] }; groups.set(k, g); }
      g.offers.push({ source: s.source, sourceName: s.sourceName, price: s.price, spots: s.spots, url: s.url, rack: s.rack, sample: !!s.sample });
    }
    const list = Array.from(groups.values());
    // reference price per course+holes: median of that course's cheapest offers (used when a feed has no rack rate)
    const byCH = {};
    list.forEach((t) => { (byCH[t.courseId + '|' + t.holes] = byCH[t.courseId + '|' + t.holes] || []).push(Math.min(...t.offers.map((o) => o.price))); });
    list.forEach((t) => {
      const arr = byCH[t.courseId + '|' + t.holes];
      t.ref = arr.length >= 3 ? FF.median(arr) : null;
    });
    return list;
  }

  /* ================= filtering / deals ================= */
  function visibleCourses() {
    return courses.filter((c) => c.dist <= S.radius || FF.pins.has(c.id)).sort((a, b) => a.dist - b.dist);
  }

  function filteredTimes() {
    const today = S.date === FF.todayStr();
    const now = FF.nowMin();
    const out = [];
    for (const t of teeTimes) {
      if (t.min < S.from || t.min > S.to) continue;
      if (S.holes !== 'any' && t.holes !== +S.holes) continue;
      if (today && t.min < now) continue;
      const offers = t.offers.filter((o) => o.spots >= S.players && (!S.maxPrice || o.price <= S.maxPrice));
      if (!offers.length) continue;
      const best = offers.reduce((a, b) => (b.price < a.price ? b : a));
      const ref = best.rack || t.ref;
      const dealPct = ref ? Math.max(0, 1 - best.price / ref) : 0;
      const hi = Math.max(...offers.map((o) => o.price));
      const crossPct = offers.length > 1 ? 1 - best.price / hi : 0;
      const tt = Object.assign({}, t, { offers, best, ref, dealPct, crossPct, saveAmt: hi - best.price, score: Math.max(dealPct, crossPct) });
      if (S.dealsOnly && tt.score < 0.12) continue;
      out.push(tt);
    }
    return out;
  }

  function groupByCourse(tts) {
    const m = new Map();
    tts.forEach((t) => { if (!m.has(t.courseId)) m.set(t.courseId, []); m.get(t.courseId).push(t); });
    return m;
  }

  function sortCourses(list, groups) {
    const keyFn = {
      time: (c) => Math.min(...groups.get(c.id).map((t) => t.min)),
      price: (c) => Math.min(...groups.get(c.id).map((t) => t.best.price)),
      deal: (c) => -Math.max(...groups.get(c.id).map((t) => t.score)),
      dist: (c) => c.dist,
    }[S.sort];
    return list.slice().sort((a, b) => keyFn(a) - keyFn(b) || a.dist - b.dist);
  }

  /* ================= rendering ================= */
  const courseById = (id) => courses.find((c) => c.id === id);

  function dealBadge(t) {
    if (t.dealPct >= 0.3) return `<span class="badge hot">🔥 ${Math.round(t.dealPct * 100)}% off</span>`;
    if (t.dealPct >= 0.15) return `<span class="badge deal">${Math.round(t.dealPct * 100)}% off</span>`;
    return '';
  }

  function chipHtml(t) {
    const cls = t.dealPct >= 0.3 ? 'hot' : t.dealPct >= 0.15 ? 'deal' : '';
    return `<button class="chip ${cls}" data-act="tt" data-tt="${esc(t.id)}" title="${t.holes} holes · ${esc(t.best.sourceName)}">
      ${fmtMin(t.min)} <b>${fmtMoney(t.best.price)}</b>${t.holes === 9 ? '<i>9h</i>' : ''}</button>`;
  }

  function courseCard(c, tts) {
    const pinned = FF.pins.has(c.id);
    const sorted = tts.slice().sort((a, b) => a.min - b.min);
    const open = expanded.has(c.id);
    const shown = open ? sorted : sorted.slice(0, 8);
    const best = tts.length ? Math.min(...tts.map((t) => t.best.price)) : null;
    const top = tts.reduce((m, t) => Math.max(m, t.dealPct), 0);
    const allOffers = tts.flatMap((t) => t.offers);
    const tag = !allOffers.length ? '' : allOffers.every((o) => o.sample) ? '<span class="badge sample">Sample</span>' : '<span class="badge live">Live</span>';
    const info = [c.dist.toFixed(1) + ' mi', c.holes ? c.holes + ' holes' : '', c.addr].filter(Boolean).map(esc).join(' · ');
    return `<article class="card ${pinned ? 'is-saved' : ''}" id="card-${esc(c.id)}">
      <div class="card-head">
        <div class="card-title">
          <h3>${esc(c.name)} ${tag}</h3>
          <div class="muted small">${info}</div>
        </div>
        <div class="card-price">
          ${best != null ? `<div class="from">from</div><div class="amt">${fmtMoney(best)}</div>` : ''}
          ${top >= 0.15 ? `<span class="badge ${top >= 0.3 ? 'hot' : 'deal'}">${Math.round(top * 100)}% off</span>` : ''}
        </div>
      </div>
      ${shown.length
        ? `<div class="chips">${shown.map(chipHtml).join('')}${sorted.length > 8 && !open ? `<button class="chip more" data-act="more" data-course="${esc(c.id)}">+${sorted.length - 8} more</button>` : ''}${open && sorted.length > 8 ? `<button class="chip more" data-act="less" data-course="${esc(c.id)}">Show less</button>` : ''}</div>`
        : `<div class="muted small nodata">${esc(emptyMsg(c))}</div>`}
      <div class="card-actions">
        <button class="btn small ${pinned ? 'active' : ''}" data-act="pin" data-course="${esc(c.id)}" aria-pressed="${pinned}">${pinned ? '★ Saved' : '☆ Save'}</button>
        <button class="btn small" data-act="map" data-course="${esc(c.id)}">Map</button>
        <a class="btn small" target="_blank" rel="noopener" href="${dirUrl(c)}">Directions</a>
        ${c.website ? `<a class="btn small" target="_blank" rel="noopener" href="${esc(c.website)}">Website</a>` : ''}
        ${c.phone ? `<a class="btn small" href="tel:${esc(c.phone.replace(/[^+\d]/g, ''))}">Call</a>` : ''}
      </div>
    </article>`;
  }

  function emptyMsg(c) {
    if (settings.workerUrl) {
      const st = courseStatus[c.id];
      if (st === 'pending') return 'Checking for live tee times…';
      if (st === 'none') return 'No live prices for this course (it doesn\'t book through a supported system). Check its website for times.';
      if (st === 'error') return 'Couldn\'t load tee times right now.';
      if (st === 'covered') return 'No open tee times match your filters on this date.';
    }
    return 'No tee times match your filters.';
  }

  function dealRow(t) {
    const c = courseById(t.courseId);
    if (!c) return '';
    const also = t.offers.length > 1 ? `<div class="small muted">Cheapest of ${t.offers.length} sites${t.saveAmt >= 1 ? ' · save ' + fmtMoney(t.saveAmt) + ' vs. highest' : ''}</div>` : '';
    return `<button class="deal-row" data-act="tt" data-tt="${esc(t.id)}">
      <div class="deal-main">
        <div class="deal-time">${fmtMin(t.min)}<span class="muted small"> · ${t.holes} holes</span></div>
        <div class="deal-course">${esc(c.name)}</div>
        <div class="small muted">${c.dist.toFixed(1)} mi · ${esc(t.best.sourceName)}</div>
        ${also}
      </div>
      <div class="deal-price">
        ${t.ref && t.dealPct > 0.02 ? `<s>${fmtMoney(t.ref)}</s>` : ''}
        <b>${fmtMoney(t.best.price)}</b>
        ${dealBadge(t) || (t.crossPct >= 0.1 ? `<span class="badge deal">Best price</span>` : '')}
      </div>
    </button>`;
  }

  const WX = (c) => c === 0 ? '☀️' : c <= 2 ? '🌤️' : c === 3 ? '☁️' : c <= 48 ? '🌫️' : c <= 67 ? '🌧️' : c <= 77 ? '🌨️' : c <= 82 ? '🌦️' : '⛈️';

  function weatherHtml() {
    if (!weather) return '';
    const w = weather;
    let score = 100;
    if (w.tmax < 55) score -= (55 - w.tmax) * 1.5;
    if (w.tmax > 90) score -= (w.tmax - 90) * 2;
    if (w.wind > 10) score -= (w.wind - 10) * 2;
    score -= w.pop * 0.5;
    score = Math.max(0, Math.min(100, Math.round(score)));
    const label = score >= 80 ? 'Great' : score >= 60 ? 'Good' : score >= 40 ? 'Fair' : 'Rough';
    return `<div class="wx" title="Forecast for ${esc(S.center.label)}">${WX(w.code)} ${Math.round(w.tmax)}°/${Math.round(w.tmin)}° · 💨 ${Math.round(w.wind)} mph · 🌧 ${w.pop}%
      <span class="score s-${label.toLowerCase()}">Golf score ${score} · ${label}</span>
      <span class="muted small">☀ ${fmtMin(w.sunrise)}–${fmtMin(w.sunset)}</span></div>`;
  }

  function renderBanner() {
    const useLive = !!settings.workerUrl;
    let msg = '';
    if (meta.courseError) msg = meta.courseError;
    else if (useLive && meta.finished && !meta.live && meta.errors.length) msg = 'Live tee times unavailable: ' + esc(meta.errors[0]) + '. Check the proxy URL in <a href="#" data-act="settings">Settings</a>.';
    else if (useLive && meta.finished && !meta.live && !meta.sample) msg = 'No live tee times found for this day and area. Nearby courses may be closed or full, or may not book through a supported system yet (currently TeeItUp). Try another day or area.';
    else if (useLive && meta.live && meta.sample) msg = 'Live prices for some courses; the rest show clearly-marked sample data.';
    else if (!useLive && !meta.live && meta.sample) msg = '<b>Sample tee times.</b> These prices are demo data. <a href="#" data-act="settings">Add your Cloudflare Worker URL</a> to get live prices anywhere.';
    else if (!useLive && !meta.live && !settings.showSample) msg = 'No tee time data source is connected. <a href="#" data-act="settings">Open settings</a> to add a live proxy or enable sample data.';
    else if (!useLive && meta.live && meta.sample) msg = 'Live data loaded for some courses; other courses show sample data.';
    if (!msg && meta.errors && meta.errors.length) msg = 'Problem: ' + esc(meta.errors[0]);
    el.banner.hidden = !msg;
    el.banner.innerHTML = msg;
  }

  function render() {
    persist();
    el.savedCount.textContent = FF.pins.count();
    renderBanner();

    const times = filteredTimes();
    const groups = groupByCourse(times);
    const vis = visibleCourses();
    let html = '';
    let summary = `<div class="sum-line"><b>${FF.fmtDate(S.date)}</b> · ${esc(S.center.label)}</div>${weatherHtml()}`;

    if (S.tab === 'times') {
      const withTimes = vis.filter((c) => groups.has(c.id));
      const count = withTimes.reduce((n, c) => n + groups.get(c.id).length, 0);
      summary += `<div class="sum-line">${count} tee time${count === 1 ? '' : 's'} at ${withTimes.length} course${withTimes.length === 1 ? '' : 's'}</div>`;
      if (settings.workerUrl && meta.finished) {
        const cov = vis.filter((c) => courseStatus[c.id] === 'covered').length;
        summary += `<div class="sum-line muted small">Live prices available for ${cov} of ${vis.length} nearby courses${meta.updated ? ' · updated ' + new Date(meta.updated).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''}</div>`;
      }
      html = sortCourses(withTimes, groups).map((c) => courseCard(c, groups.get(c.id))).join('');
      const others = vis.filter((c) => !groups.has(c.id));
      if (!withTimes.length) html = `<div class="empty"><p>No tee times match.</p><p class="muted small">Try widening the time window, radius or price, or pick another day.</p></div>`;
      if (others.length) html += `<details class="others"><summary>${others.length} other course${others.length === 1 ? '' : 's'} nearby with no matching times</summary>${others.map((c) => courseCard(c, [])).join('')}</details>`;
    } else if (S.tab === 'deals') {
      const deals = times.filter((t) => t.score >= 0.1 && courseById(t.courseId) && visibleCourses().includes(courseById(t.courseId)))
        .sort((a, b) => b.score - a.score || a.best.price - b.best.price).slice(0, 60);
      summary += `<div class="sum-line">${deals.length} deal${deals.length === 1 ? '' : 's'} found — priced below the course's usual rate, or cheaper on one site than another.</div>`;
      html = deals.length ? `<div class="deal-list">${deals.map(dealRow).join('')}</div>` : `<div class="empty"><p>No standout deals right now.</p><p class="muted small">Try a different day, or relax your filters.</p></div>`;
    } else {
      const pins = FF.pins.list().map((p) => courseById(p.id) || Object.assign({}, p, { dist: FF.miles(S.center.lat, S.center.lon, p.lat, p.lon) }));
      summary += `<div class="sum-line">${pins.length} saved course${pins.length === 1 ? '' : 's'} · stored on this device, available offline</div>`;
      html = pins.length
        ? pins.sort((a, b) => a.dist - b.dist).map((c) => courseCard(c, groups.get(c.id) || [])).join('')
        : `<div class="empty"><p>Nothing saved yet.</p><p class="muted small">Tap ☆ Save on any course or map pin to keep it here.</p></div>`;
    }

    el.summary.innerHTML = summary;
    el.list.innerHTML = html;
    renderMap(groups);
  }

  /* ================= detail dialog ================= */
  function openTT(id) {
    const t = ttById[id];
    if (!t) return;
    const c = courseById(t.courseId);
    if (!c) return;
    // recompute with current player filter, but show every offer for transparency
    const offers = t.offers.slice().sort((a, b) => a.price - b.price);
    const best = offers[0];
    const ref = best.rack || t.ref;
    const pct = ref ? Math.max(0, 1 - best.price / ref) : 0;
    const pinned = FF.pins.has(c.id);
    const sample = offers.some((o) => o.sample);
    el.ttBody.innerHTML = `
      <h2>${esc(c.name)}</h2>
      <p class="lead">${FF.fmtDate(t.date)} · <b>${fmtMin(t.min)}</b> · ${t.holes} holes</p>
      ${pct >= 0.1 ? `<p><span class="badge ${pct >= 0.3 ? 'hot' : 'deal'}">${Math.round(pct * 100)}% below the usual ${fmtMoney(ref)}</span></p>` : ''}
      <div class="offers">
        ${offers.map((o, i) => `<a class="offer ${i === 0 ? 'best' : ''}" target="_blank" rel="noopener noreferrer" href="${esc(o.url)}">
          <span><b>${esc(o.sourceName)}</b>${i === 0 && offers.length > 1 ? ' <span class="badge deal">Lowest</span>' : ''}<br><span class="small muted">up to ${o.spots} player${o.spots > 1 ? 's' : ''}</span></span>
          <span class="offer-price">${fmtMoney(o.price)}<small>/player</small><br><span class="small">Book ↗</span></span></a>`).join('')}
      </div>
      <p class="small muted">Group of ${S.players}: <b>${fmtMoney(best.price * S.players)}</b> total at the lowest price.</p>
      ${sample ? '<p class="note small">This slot is <b>sample data</b>. The button opens the provider\'s search for this course so you can check real availability.</p>' : '<p class="small muted">Prices come from the data feed; confirm final price and fees on the booking page.</p>'}
      <div class="btn-row">
        <button class="btn" data-act="pin" data-course="${esc(c.id)}">${pinned ? '★ Saved' : '☆ Save course'}</button>
        <button class="btn" data-act="ics" data-tt="${esc(t.id)}">📅 Add to calendar</button>
        <a class="btn" target="_blank" rel="noopener" href="${dirUrl(c)}">Directions</a>
        <button class="btn" data-act="share">Share search</button>
      </div>`;
    if (!el.ttDialog.open) el.ttDialog.showModal();
  }

  function downloadIcs(t) {
    const c = courseById(t.courseId);
    const d = t.date.replace(/-/g, '');
    const stamp = (m) => `${d}T${FF.pad(Math.floor(m / 60))}${FF.pad(m % 60)}00`;
    const esc2 = (s) => String(s).replace(/([,;\\])/g, '\\$1').replace(/\n/g, '\\n');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fairway Finder//EN', 'BEGIN:VEVENT',
      `UID:${FF.hash(t.id + t.date)}@fairwayfinder`, `DTSTAMP:${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`,
      `DTSTART:${stamp(t.min)}`, `DTEND:${stamp(t.min + (t.holes === 9 ? 135 : 270))}`,
      `SUMMARY:${esc2('Golf – ' + c.name)}`, `LOCATION:${esc2(c.addr || c.name)}`,
      `DESCRIPTION:${esc2(t.holes + ' holes · ' + fmtMoney(t.best.price) + '/player via ' + t.best.sourceName)}`,
      'END:VEVENT', 'END:VCALENDAR'];
    FF.download('tee-time.ics', lines.join('\r\n'), 'text/calendar');
  }

  /* ================= actions ================= */
  function togglePin(id) {
    const c = courseById(id);
    if (!c) return;
    const on = FF.pins.toggle(c);
    toast(on ? `Saved ${c.name}` : `Removed ${c.name}`);
    map.closePopup();
    render();
    if (el.ttDialog.open) { const b = el.ttBody.querySelector('[data-act="pin"]'); if (b) b.textContent = on ? '★ Saved' : '☆ Save course'; }
  }

  function showCourseOnMap(id) {
    const c = courseById(id), m = markerById[id];
    if (!c) return;
    setView('map');
    setTimeout(() => {
      map.invalidateSize();
      map.setView([c.lat, c.lon], Math.max(map.getZoom(), 13));
      if (m) m.openPopup();
    }, 60);
  }

  function showCourseInList(id) {
    map.closePopup();
    if (S.tab !== 'times' && S.tab !== 'saved') setTab('times');
    setView('list');
    expanded.add(id);
    render();
    const card = document.getElementById('card-' + id);
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'start' });
      card.classList.add('flash');
      setTimeout(() => card.classList.remove('flash'), 1600);
    }
  }

  function onAction(e) {
    if (e._ffDone) return;
    const a = e.target.closest('[data-act]');
    if (!a) return;
    e._ffDone = true;
    const act = a.dataset.act;
    if (act === 'pin') togglePin(a.dataset.course);
    else if (act === 'tt') { map.closePopup(); openTT(a.dataset.tt); }
    else if (act === 'more') { expanded.add(a.dataset.course); render(); }
    else if (act === 'less') { expanded.delete(a.dataset.course); render(); }
    else if (act === 'map') showCourseOnMap(a.dataset.course);
    else if (act === 'show') showCourseInList(a.dataset.course);
    else if (act === 'ics') { const t = ttById[a.dataset.tt]; if (t) downloadIcs(t); }
    else if (act === 'retry') { e.preventDefault(); loadCourses(); }
    else if (act === 'settings') { e.preventDefault(); openSettings(); }
    else if (act === 'share') {
      persist();
      const url = location.href;
      if (navigator.share) navigator.share({ title: 'Tee times', url }).catch(() => {});
      else if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => toast('Link copied'), () => toast(url));
      else toast(url);
    }
  }

  /* ================= tabs / views ================= */
  function setTab(tab) {
    S.tab = tab;
    $$('.tab').forEach((b) => { const on = b.dataset.tab === tab; b.classList.toggle('active', on); b.setAttribute('aria-selected', on); });
    render();
    el.list.parentElement.scrollTop = 0;
  }
  function setView(v) {
    S.view = v;
    el.main.dataset.view = v;
    $$('.seg').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
    if (v === 'map') setTimeout(() => map.invalidateSize(), 50);
  }

  /* ================= settings ================= */
  function openSettings() {
    el.setSample.checked = settings.showSample;
    el.setWorker.value = settings.workerUrl;
    el.workerMsg.textContent = '';
    el.setFeeds.value = settings.feeds.join('\n');
    el.setTheme.value = settings.theme;
    if (!el.settingsDialog.open) el.settingsDialog.showModal();
  }
  function saveSettings() {
    const w = el.setWorker.value.trim().replace(/\/+$/, '');
    const nextWorker = /^https?:\/\/\S+$/i.test(w) ? w : '';
    if (nextWorker && !settings.workerUrl) { el.setSample.checked = false; } // real data replaces demo data
    settings.workerUrl = nextWorker;
    settings.showSample = el.setSample.checked;
    settings.feeds = el.setFeeds.value.split('\n').map((s) => s.trim()).filter(Boolean);
    settings.theme = el.setTheme.value;
    FF.store.set('settings', settings);
    applyTheme();
  }

  /* ================= location ================= */
  async function setLocation(loc) {
    S.center = loc;
    el.locInput.value = loc.label;
    await loadCourses();
  }

  /* ================= init ================= */
  function fillTimeSelects() {
    let opts = '';
    for (let m = 300; m <= 1290; m += 30) opts += `<option value="${m}">${fmtMin(m)}</option>`;
    el.fFrom.innerHTML = opts; el.fTo.innerHTML = opts;
  }

  function syncControls() {
    el.locInput.value = S.center.label;
    el.dateInput.value = S.date; el.dateInput.min = FF.todayStr();
    el.players.value = S.players;
    el.fFrom.value = S.from; el.fTo.value = S.to;
    el.fHoles.value = S.holes; el.fMax.value = S.maxPrice || '';
    if (![...el.fRadius.options].some((o) => +o.value === S.radius)) S.radius = 15;
    el.fRadius.value = S.radius; el.fSort.value = S.sort; el.fDeals.checked = S.dealsOnly;
    $$('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === S.tab));
  }

  function bind() {
    document.addEventListener('click', onAction);

    el.locForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const q = el.locInput.value.trim();
      if (!q) return;
      try { setLoading(true, 'Searching location…'); await setLocation(await FF.geo.geocode(q)); }
      catch (err) { setLoading(false); toast(err.message); }
    });
    el.locBtn.addEventListener('click', async () => {
      try { setLoading(true, 'Getting your location…'); await setLocation(await FF.geo.locate()); }
      catch (err) { setLoading(false); toast(err.message); }
    });

    const setDate = (d) => { if (d < FF.todayStr()) d = FF.todayStr(); S.date = d; el.dateInput.value = d; loadTimes(false); };
    el.dateInput.addEventListener('change', () => el.dateInput.value && setDate(el.dateInput.value));
    el.prevDay.addEventListener('click', () => setDate(FF.addDays(S.date, -1)));
    el.nextDay.addEventListener('click', () => setDate(FF.addDays(S.date, 1)));

    el.players.addEventListener('change', () => { S.players = +el.players.value; render(); });
    el.fFrom.addEventListener('change', () => { S.from = +el.fFrom.value; if (S.to < S.from) { S.to = S.from; el.fTo.value = S.to; } render(); });
    el.fTo.addEventListener('change', () => { S.to = +el.fTo.value; if (S.from > S.to) { S.from = S.to; el.fFrom.value = S.from; } render(); });
    el.fHoles.addEventListener('change', () => { S.holes = el.fHoles.value; render(); });
    el.fMax.addEventListener('input', FF.debounce(() => { S.maxPrice = Math.max(0, +el.fMax.value || 0); render(); }, 250));
    el.fSort.addEventListener('change', () => { S.sort = el.fSort.value; render(); });
    el.fDeals.addEventListener('change', () => { S.dealsOnly = el.fDeals.checked; render(); });
    el.fRadius.addEventListener('change', () => { S.radius = +el.fRadius.value; loadCourses(); });
    $$('.presets .chip-btn').forEach((b) => b.addEventListener('click', () => {
      S.from = +b.dataset.from; S.to = +b.dataset.to; el.fFrom.value = S.from; el.fTo.value = S.to; render();
    }));

    el.filtersToggle.addEventListener('click', () => {
      const open = el.filtersPanel.classList.toggle('open');
      el.filtersToggle.setAttribute('aria-expanded', open);
      el.filtersToggle.textContent = open ? 'Filters ▴' : 'Filters ▾';
      setTimeout(() => map.invalidateSize(), 50);
    });

    $$('.tab').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
    $$('.seg').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

    el.settingsBtn.addEventListener('click', openSettings);
    [el.setSample, el.setTheme, el.setWorker].forEach((x) => x.addEventListener('change', () => { saveSettings(); loadTimes(false); }));
    el.btnTestWorker.addEventListener('click', async () => {
      const w = el.setWorker.value.trim();
      if (!/^https?:\/\/\S+$/i.test(w)) { el.workerMsg.textContent = 'Enter the full Worker URL first.'; return; }
      el.workerMsg.textContent = 'Testing…';
      try { await FF.providers.ping(w); el.workerMsg.textContent = '✅ Connected.'; }
      catch (e) { el.workerMsg.textContent = '❌ Could not reach it (' + e.message + '). Check the URL and that ALLOWED_ORIGINS includes this site.'; }
    });
    el.setFeeds.addEventListener('change', () => { saveSettings(); loadTimes(false); });
    el.btnClear.addEventListener('click', () => { FF.store.clearCache(); toast('Cache cleared'); loadCourses(); });
    el.btnExport.addEventListener('click', () => FF.download('fairway-finder-saved.json', JSON.stringify(FF.pins.all(), null, 2), 'application/json'));
    el.fileImport.addEventListener('change', async () => {
      const f = el.fileImport.files[0];
      if (!f) return;
      try { const n = FF.pins.merge(JSON.parse(await f.text())); toast(`Imported ${n} course${n === 1 ? '' : 's'}`); mergePinned(); loadTimes(false); }
      catch (e) { toast('Could not read that file'); }
      el.fileImport.value = '';
    });
    // click on dialog backdrop closes it
    [el.ttDialog, el.settingsDialog].forEach((d) => d.addEventListener('click', (e) => { if (e.target === d) d.close(); }));
  }

  function init() {
    applyTheme();
    fillTimeSelects();
    syncControls();
    initMap();
    bind();
    setView(window.matchMedia('(min-width: 900px)').matches ? 'list' : S.view === 'map' ? 'map' : 'list');
    if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    }
    window.addEventListener('resize', FF.debounce(() => map.invalidateSize(), 150));
    loadCourses();
  }

  init();
})();

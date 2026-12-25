/* Tee-time providers.
 *
 *   1. Live proxy  – asks the Cloudflare Worker (worker/worker.js) which booking system each nearby course uses and
 *                    fetches its tee times on demand. Works for any location. Results stream in progressively.
 *   2. JSON feeds  – optional extra feed URLs from Settings (same format the Worker is normalized to).
 *   3. Sample data – clearly-labelled demo slots, only for courses with no live coverage (off by default once a
 *                    proxy is configured).
 *
 * Every adapter yields normalized slots:
 *   { courseId, date:'YYYY-MM-DD', min:minutesFromMidnight, price, holes, spots, source, sourceName, url, rack?, sample? }
 */
(function () {
  const FF = window.FF;
  const enc = encodeURIComponent;
  const DAY = 864e5;
  const MAX_LIVE_COURSES = 40;   // nearest courses looked up per search
  const CONCURRENCY = 6;

  /* ---------- booking deep links (sample data only) ---------- */
  const SOURCES = {
    golfnow: { name: 'GolfNow', url: (c) => 'https://www.golfnow.com/tee-times/search?q=' + enc(c.name) },
    teeoff: { name: 'TeeOff', url: (c) => 'https://www.teeoff.com/tee-times/search?q=' + enc(c.name) },
    direct: { name: 'Course website', url: (c) => c.website || 'https://www.google.com/search?q=' + enc(c.name + ' tee times') },
  };

  /* ---------- sample provider ---------- */
  function defaultSun(date) {
    const m = +date.slice(5, 7);
    if (m >= 11 || m <= 2) return { open: 450, close: 1010 };
    if (m >= 5 && m <= 8) return { open: 360, close: 1210 };
    return { open: 390, close: 1100 };
  }

  function sampleSlots(course, date, sun) {
    const r = FF.rng(FF.hash(course.id + '|' + date));
    if (r() < 0.12) return [];
    const weekend = [0, 6].includes(FF.dow(date));
    const rack18 = Math.round((32 + Math.floor(r() * 70)) * (weekend ? 1.25 : 1));
    const interval = [8, 9, 10, 12][Math.floor(r() * 4)];
    const keys = Object.keys(SOURCES).filter(() => r() < 0.7);
    if (!keys.length) keys.push('direct');
    const booked = 0.3 + r() * 0.45;
    const out = [];
    for (let t = Math.ceil(sun.open / 10) * 10; t <= sun.close - 135; t += interval) {
      if (r() < booked) continue;
      let holes = r() < 0.2 ? 9 : 18;
      if (t > sun.close - 270) holes = 9;
      const tod = t < 600 ? 1 : t < 840 ? 0.88 : t < 960 ? 0.72 : 0.55;
      const base = rack18 * (holes === 9 ? 0.6 : 1) * tod;
      const spots = 1 + Math.floor(r() * 4);
      const nOffers = Math.min(keys.length, 1 + (r() < 0.5 ? 1 : 0) + (r() < 0.2 ? 1 : 0));
      const picks = keys.slice().sort(() => r() - 0.5).slice(0, nOffers);
      for (const k of picks) {
        const promo = r() < 0.25 ? 0.1 + r() * 0.3 : 0;
        out.push({
          courseId: course.id, date, min: t, holes, spots,
          price: Math.max(12, Math.round(base * (1 - promo) * (0.95 + r() * 0.1))),
          source: k, sourceName: SOURCES[k].name, url: SOURCES[k].url(course), sample: true,
        });
      }
    }
    return out;
  }

  /* ---------- feed matching / normalizing ---------- */
  const STOP = new Set(['golf', 'course', 'courses', 'club', 'country', 'the', 'and', 'at', 'of', 'gc', 'cc', 'links', 'park']);
  const tokens = (s) => String(s).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
  const httpUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : '');

  /** Map feed courses onto known courses. `hints` are courses we already know resolved to this feed (nearest wins). */
  function matchFeedCourses(feedCourses, courses, hints) {
    const idMap = {}, added = [];
    for (const fc of feedCourses) {
      if (!fc || fc.id == null || !isFinite(fc.lat) || !isFinite(fc.lon)) continue;
      let best = null, bestD = 0.6;
      if (hints && hints.length) {
        let hd = 3;
        for (const h of hints) { const d = FF.miles(fc.lat, fc.lon, h.lat, h.lon); if (d < hd) { hd = d; best = h; } }
      }
      if (!best) {
        const ft = tokens(fc.name || '');
        for (const c of courses) {
          const d = FF.miles(fc.lat, fc.lon, c.lat, c.lon);
          if (d < bestD && tokens(c.name).some((w) => ft.includes(w))) { best = c; bestD = d; }
        }
      }
      if (best) idMap[fc.id] = best.id;
      else {
        const nc = { id: 'feed-' + fc.id, name: fc.name || 'Course', lat: +fc.lat, lon: +fc.lon, website: httpUrl(fc.website), phone: fc.phone || '', addr: fc.addr || '', holes: fc.holes || null };
        added.push(nc); idMap[fc.id] = nc.id;
      }
    }
    return { idMap, added };
  }

  function normalizeFeedSlot(s, idMap, courseById) {
    const m = /T(\d{2}):(\d{2})/.exec(s.start);
    if (!m || !isFinite(s.price)) return null;
    const cid = idMap[s.courseId] || s.courseId;
    const course = courseById[cid];
    if (!course) return null;
    const src = String(s.source || 'Feed');
    const key = src.toLowerCase().replace(/\s+/g, '');
    return {
      courseId: cid, date: String(s.start).slice(0, 10), min: +m[1] * 60 + +m[2],
      price: +s.price, holes: +s.holes === 9 ? 9 : 18, spots: Math.max(1, Math.min(4, +s.players || 4)),
      source: key, sourceName: (SOURCES[key] && SOURCES[key].name) || src,
      url: httpUrl(s.url) || (SOURCES[key] ? SOURCES[key].url(course) : SOURCES.direct.url(course)),
      rack: isFinite(s.rackPrice) ? +s.rackPrice : undefined,
    };
  }

  /* ---------- custom JSON feeds ---------- */
  async function loadFeed(url, date) {
    const r = await fetch(url, { cache: 'no-cache' });
    if (!r.ok) throw new Error(`${url} → HTTP ${r.status}`);
    const j = await r.json();
    return {
      updated: j.updated || null,
      courses: Array.isArray(j.courses) ? j.courses : [],
      slots: (Array.isArray(j.slots) ? j.slots : []).filter((s) => s && String(s.start).startsWith(date)),
    };
  }

  /* ---------- live proxy ---------- */
  async function workerJson(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 25000);
    try {
      const r = await fetch(url, { signal: ctl.signal });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  /** Which booking alias does this course use? Cached per course (30 days if found, 7 days if not). */
  async function resolveCourse(base, c) {
    if (FF.store.cacheGet('resn:' + c.id, 7 * DAY)) return null;
    const hit = FF.store.cacheGet('res:' + c.id, 30 * DAY);
    if (hit) return hit;
    const q = `name=${enc(c.name)}&lat=${c.lat}&lon=${c.lon}&website=${enc(c.website || '')}`;
    const r = await workerJson(`${base}/resolve?${q}`);
    if (r && r.alias) { const v = { alias: r.alias, bookHost: r.bookHost }; FF.store.cacheSet('res:' + c.id, v); return v; }
    FF.store.cacheSet('resn:' + c.id, true);
    return null;
  }

  const ttMemo = new Map(); // session cache of tee-time responses
  function fetchAliasTimes(base, alias, bookHost, date) {
    const key = `${base}|${alias}|${date}`;
    const hit = ttMemo.get(key);
    if (hit && Date.now() - hit.t < 3 * 60e3) return hit.p;
    const p = workerJson(`${base}/teetimes?alias=${enc(alias)}&date=${date}&bookHost=${enc(bookHost || '')}`);
    ttMemo.set(key, { t: Date.now(), p });
    p.catch(() => ttMemo.delete(key));
    return p;
  }

  async function pool(items, n, fn) {
    let i = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) { const item = items[i++]; await fn(item); }
    }));
  }

  async function runLive(ctx, state, emit) {
    const base = ctx.settings.workerUrl.replace(/\/+$/, '');
    const targets = ctx.courses.filter((c) => c.id.indexOf('feed-') !== 0)
      .sort((a, b) => (FF.pins.has(b.id) ? 1 : 0) - (FF.pins.has(a.id) ? 1 : 0) || (a.dist || 0) - (b.dist || 0))
      .slice(0, MAX_LIVE_COURSES);
    const inTargets = new Set(targets.map((c) => c.id));
    ctx.courses.forEach((c) => { if (!inTargets.has(c.id)) state.resolved[c.id] = 'skip'; });
    state.total = targets.length;

    const byAlias = new Map(); // alias -> { hints:[courses], promise }
    let lastEmit = 0;
    const tick = () => { if (Date.now() - lastEmit > 500) { lastEmit = Date.now(); emit(); } };

    await pool(targets, CONCURRENCY, async (c) => {
      try {
        const r = await resolveCourse(base, c);
        if (!r) { state.resolved[c.id] = 'no'; return; }
        state.resolved[c.id] = 'yes';
        let e = byAlias.get(r.alias);
        if (!e) {
          e = { hints: [], promise: null };
          byAlias.set(r.alias, e);
          e.promise = fetchAliasTimes(base, r.alias, r.bookHost, ctx.date).then((j) => {
            state.feeds.push({
              updated: j.updated, hints: e.hints,
              courses: (j.facilities || []).map((f) => ({ id: 'teeitup-' + f.id, name: f.name, lat: f.lat, lon: f.lon, addr: f.address, phone: f.phone })),
              slots: (j.slots || []).map((s) => ({ courseId: 'teeitup-' + s.facilityId, start: s.start, price: s.price, holes: s.holes, players: s.players, source: 'TeeItUp', url: s.url })),
            });
          });
        }
        e.hints.push(c);
        await e.promise;
      } catch (err) {
        state.resolved[c.id] = 'err';
        if (state.errors.length < 3) state.errors.push('Live lookup failed for ' + c.name + ' (' + err.message + ')');
      } finally {
        state.done++;
        tick();
      }
    });
  }

  /* ---------- assemble a result from everything gathered so far ---------- */
  function buildResult(ctx, state) {
    const res = { slots: [], newCourses: [], live: false, sample: false, updated: null, errors: state.errors.slice(), status: {}, progress: { done: state.done, total: state.total } };
    const all = ctx.courses.slice();
    const covered = new Set();

    for (const fd of state.feeds) {
      const { idMap, added } = matchFeedCourses(fd.courses, all, fd.hints);
      added.forEach((c) => { all.push(c); res.newCourses.push(c); });
      Object.values(idMap).forEach((id) => covered.add(id));
      const byId = Object.fromEntries(all.map((c) => [c.id, c]));
      for (const s of fd.slots) {
        const n = normalizeFeedSlot(s, idMap, byId);
        if (n) res.slots.push(n);
      }
      if (fd.slots.length) res.live = true;
      if (fd.updated && (!res.updated || fd.updated > res.updated)) res.updated = fd.updated;
    }
    const liveIds = new Set(res.slots.map((s) => s.courseId));

    const useLive = !!ctx.settings.workerUrl;
    const pendingNow = (c) => useLive && !state.finished && !state.resolved[c.id];
    if (ctx.settings.showSample) {
      const sun = ctx.sun || defaultSun(ctx.date);
      for (const c of all) {
        if (liveIds.has(c.id) || covered.has(c.id) || state.resolved[c.id] === 'yes' || pendingNow(c)) continue;
        const s = sampleSlots(c, ctx.date, sun);
        if (s.length) res.sample = true;
        res.slots.push(...s);
      }
    }

    all.forEach((c) => {
      const st = state.resolved[c.id];
      res.status[c.id] = covered.has(c.id) || st === 'yes' ? 'covered' : st === 'err' ? 'error' : pendingNow(c) ? 'pending' : useLive ? 'none' : 'n/a';
    });
    return res;
  }

  /* ---------- public API ---------- */
  async function load(ctx) {
    // ctx: { courses, date, sun, settings, onPartial? }
    const state = { feeds: [], errors: [], resolved: {}, done: 0, total: 0, finished: false };
    const customFeeds = (ctx.settings.feeds || []).filter(Boolean);
    await Promise.all(customFeeds.map((u) => loadFeed(u, ctx.date).then((f) => state.feeds.push(f), (e) => state.errors.push(e.message))));

    if (ctx.settings.workerUrl) {
      try { await runLive(ctx, state, () => ctx.onPartial && ctx.onPartial(buildResult(ctx, state))); }
      catch (e) { state.errors.push('Live proxy error: ' + e.message); }
    }
    state.finished = true;
    return buildResult(ctx, state);
  }

  async function ping(base) {
    const j = await workerJson(base.replace(/\/+$/, '') + '/health');
    if (!j || !j.ok) throw new Error('Unexpected response');
    return j;
  }

  FF.providers = { load, ping, SOURCES };
})();

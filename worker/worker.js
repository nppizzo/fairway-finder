/**
 * Fairway Finder – Cloudflare Worker proxy.
 *
 * Why it exists: the booking engines' JSON APIs don't send CORS headers for other websites, so a static page can't
 * call them. This Worker calls them server-side and returns clean JSON with CORS enabled.
 *
 *   GET /health
 *   GET /resolve?name=&lat=&lon=&website=   -> which TeeItUp "alias" (if any) a course books through
 *   GET /teetimes?alias=&date=YYYY-MM-DD[&bookHost=]  -> normalized tee times for that alias on that day
 *
 * Single file, no dependencies: paste it into the Cloudflare dashboard editor, or deploy with wrangler.
 * Config (Worker "Variables"):  ALLOWED_ORIGINS = comma-separated list of site origins allowed to call it
 *                               (e.g. "https://you.github.io,http://localhost:8000"). Unset or "*" = anyone.
 *
 * Adding another booking engine later: add a resolver + a normalizer next to the TeeItUp ones below.
 */

const API = 'https://phx-api-be-east-1b.kenna.io';
const UA = 'Mozilla/5.0 (compatible; FairwayFinder personal tee-time viewer)';
const ALIAS_OK = /^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/;
const LINK_RE = /https?:\/\/([a-z0-9-]+)\.book\.teeitup\.(com|golf)/i;
const MIN = 60e3, DAY = 864e5;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------- tiny in-memory cache (per Worker isolate; the browser also caches) ---------- */
const cache = new Map();
function memo(key, ttl, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.p;
  const p = fn();
  cache.set(key, { exp: Date.now() + ttl, p });
  p.catch(() => { if (cache.get(key) && cache.get(key).p === p) cache.delete(key); });
  if (cache.size > 400) {
    const now = Date.now();
    for (const [k, v] of cache) if (v.exp < now) cache.delete(k);
    if (cache.size > 400) cache.delete(cache.keys().next().value);
  }
  return p;
}

/* ---------- helpers ---------- */
function miles(lat1, lon1, lat2, lon2) {
  const r = Math.PI / 180, dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 7917.6 * Math.asin(Math.sqrt(a));
}

const fmtCache = new Map();
function localStamp(iso, tz) {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    fmtCache.set(tz, f);
  }
  const p = {};
  for (const x of f.formatToParts(new Date(iso))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

function corsFor(req, env) {
  const allow = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  if (allow.includes('*')) return { 'Access-Control-Allow-Origin': '*' };
  const origin = req.headers.get('Origin') || '';
  return allow.includes(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : null;
}

function json(body, status, headers, maxAge) {
  return new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store' }, headers),
  });
}

/** Only fetch ordinary public http(s) sites; never IPs, localhost or odd ports. */
function safeUrl(s) {
  if (!s) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (!/^https?:$/.test(u.protocol) || u.port) return null;
    const h = u.hostname.toLowerCase();
    if (!h.includes('.') || /^[\d.]+$/.test(h) || h.includes(':') || /(^|\.)(local|internal|localhost|lan)$/.test(h)) return null;
    return u.href;
  } catch (e) { return null; }
}

/* ---------- TeeItUp ---------- */
async function upstream(path, alias) {
  let r;
  try {
    r = await fetch(API + path, { headers: { 'x-be-alias': alias, 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
  } catch (e) { throw new HttpError(504, 'Booking service timed out'); }
  if (r.status >= 400 && r.status < 500) throw new HttpError(404, 'Unknown course or bad request');
  if (!r.ok) throw new HttpError(502, 'Booking service error ' + r.status);
  return r.json();
}

function facilitiesFor(alias) {
  return memo('fac:' + alias, DAY, async () => {
    const j = await upstream('/facilities', alias);
    const fac = (Array.isArray(j) ? j : [])
      .filter((f) => f && f.id && f.location && !f.isSimulator)
      .map((f) => ({ id: f.id, courseId: f.courseId, name: f.name, timeZone: f.timeZone || 'America/Chicago', lat: f.location[1], lon: f.location[0], address: f.address || '', phone: f.phone || '' }));
    if (!fac.length) throw new HttpError(404, 'No such course');
    return fac;
  });
}

function guessAliases(name) {
  const base = name.toLowerCase().replace(/&/g, 'and').replace(/'/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!base) return [];
  return base.includes('golf') ? [base] : [base, base + '-golf-course'];
}

async function getText(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'text/html' }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    return (await r.text()).slice(0, 700000);
  } catch (e) { return null; }
}

/** Look for a <alias>.book.teeitup.(com|golf) link on the course's site (home page + a few booking-looking pages). */
async function scanSite(website) {
  const home = await getText(website);
  if (!home) return null;
  let m = LINK_RE.exec(home);
  if (m) return { alias: m[1].toLowerCase(), tld: m[2].toLowerCase() };
  const host = new URL(website).host;
  const subs = [];
  for (const x of home.matchAll(/href=["']([^"']+)["']/gi)) {
    if (!/tee|book|reserv/i.test(x[1]) || /^(mailto|tel):/i.test(x[1])) continue;
    try { const u = new URL(x[1], website); if (u.host === host && /^https?:$/.test(u.protocol) && !subs.includes(u.href)) subs.push(u.href); } catch (e) { /* ignore */ }
  }
  const pages = await Promise.all(subs.slice(0, 3).map(getText));
  for (const p of pages) {
    m = p && LINK_RE.exec(p);
    if (m) return { alias: m[1].toLowerCase(), tld: m[2].toLowerCase() };
  }
  return null;
}

async function resolve(url) {
  const name = (url.searchParams.get('name') || '').trim().slice(0, 120);
  const lat = parseFloat(url.searchParams.get('lat')), lon = parseFloat(url.searchParams.get('lon'));
  if (!name || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new HttpError(400, 'name, lat and lon are required');
  const website = safeUrl(url.searchParams.get('website'));

  return memo(`res:${name.toLowerCase()}|${lat.toFixed(3)}|${lon.toFixed(3)}`, DAY, async () => {
    // an alias only counts if the booking API returns a course within 1.5 mi of where we expect it
    const near = async (alias, tld) => {
      try {
        const fac = await facilitiesFor(alias);
        return fac.some((f) => miles(lat, lon, f.lat, f.lon) < 1.5) ? { alias, bookHost: `${alias}.book.teeitup.${tld}`, facilities: fac } : null;
      } catch (e) { return null; }
    };
    const guesses = guessAliases(name).filter((a) => ALIAS_OK.test(a));
    const [scanned, ...guessed] = await Promise.all([
      website ? scanSite(website).then((s) => (s && ALIAS_OK.test(s.alias) ? near(s.alias, s.tld) : null)).catch(() => null) : null,
      ...guesses.map((a) => near(a, 'golf')),
    ]);
    return scanned || guessed.find(Boolean) || { alias: null };
  });
}

function price(rate) {
  const v = ['greenFeeWalking', 'greenFeeCart'].map((k) => rate[k]).filter((x) => typeof x === 'number' && x > 0);
  return v.length ? Math.round(Math.min(...v)) / 100 : null; // API values are cents
}

async function teetimes(url) {
  const alias = (url.searchParams.get('alias') || '').toLowerCase();
  const date = url.searchParams.get('date') || '';
  if (!ALIAS_OK.test(alias)) throw new HttpError(400, 'bad alias');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
  const days = (Date.parse(date + 'T12:00:00Z') - Date.now()) / DAY;
  if (!(days > -1.5 && days < 45)) throw new HttpError(400, 'date out of range');
  let bookHost = url.searchParams.get('bookHost') || `${alias}.book.teeitup.golf`;
  if (!new RegExp(`^${alias}\\.book\\.teeitup\\.(com|golf)$`).test(bookHost)) bookHost = `${alias}.book.teeitup.golf`;

  const fac = await facilitiesFor(alias);
  const ids = fac.map((f) => f.id).join(',');
  const data = await memo(`tt:${alias}:${date}`, 2 * MIN, () => upstream(`/v2/tee-times?date=${date}&facilityIds=${ids}`, alias));
  const byCourse = Object.fromEntries(fac.map((f) => [f.courseId, f]));

  const slots = [];
  for (const block of Array.isArray(data) ? data : []) {
    const f = byCourse[block.courseId];
    if (!f) continue;
    for (const tt of block.teetimes || []) {
      let start;
      try { start = localStamp(tt.teetime, f.timeZone); } catch (e) { continue; }
      if (start.slice(0, 10) !== date) continue;
      const left = Math.max(0, (Number(tt.maxPlayers) || 4) - (Number(tt.bookedPlayers) || 0));
      const best = {};
      for (const r of tt.rates || []) {
        if (r.isSimulator) continue;
        const p = price(r), h = r.holes === 9 ? 9 : 18;
        if (p != null && (!best[h] || p < best[h].p)) best[h] = { p, r };
      }
      for (const h of Object.keys(best)) {
        const { p, r } = best[h];
        const players = Math.min(left, Math.max(...((r.allowedPlayers && r.allowedPlayers.length) ? r.allowedPlayers : [1, 2, 3, 4])));
        if (players < 1) continue;
        slots.push({ facilityId: f.id, start, price: p, holes: +h, players, url: `https://${bookHost}/?course=${f.id}&date=${date}` });
      }
    }
  }
  slots.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : a.facilityId - b.facilityId));
  return { updated: new Date().toISOString(), bookHost, facilities: fac.map(({ courseId, ...rest }) => rest), slots };
}

/* ---------- entry point ---------- */
export default {
  async fetch(req, env) {
    const cors = corsFor(req, env || {});
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: cors ? 204 : 403, headers: Object.assign({ 'Access-Control-Allow-Methods': 'GET, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' }, cors || {}) });
    }
    if (!cors) return json({ error: 'Origin not allowed. Add it to ALLOWED_ORIGINS.' }, 403, {});
    if (req.method !== 'GET') return json({ error: 'GET only' }, 405, cors);

    const url = new URL(req.url);
    try {
      switch (url.pathname) {
        case '/':
        case '/health':
          return json({ ok: true, service: 'fairway-finder-proxy', engines: ['teeitup'] }, 200, cors, 60);
        case '/resolve':
          return json(await resolve(url), 200, cors, 3600);
        case '/teetimes':
          return json(await teetimes(url), 200, cors, 60);
        default:
          return json({ error: 'Not found' }, 404, cors);
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      return json({ error: status === 500 ? 'Internal error' : e.message }, status, cors);
    }
  },
};

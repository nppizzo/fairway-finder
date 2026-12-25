/* Geocoding (Nominatim), course discovery (Overpass / OpenStreetMap) and weather (Open-Meteo).
   All three are free, keyless and CORS-enabled, so they work from a static site. */
(function () {
  const FF = window.FF;
  const DAY = 864e5;

  const OVERPASS = [
    'https://overpass-api.de/api/interpreter',
    'https://overpass.kumi.systems/api/interpreter',
    'https://overpass.private.coffee/api/interpreter',
  ];

  async function fetchJson(url, opts, timeoutMs) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 20000);
    try {
      const r = await fetch(url, Object.assign({ signal: ctl.signal }, opts || {}));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return await r.json();
    } finally { clearTimeout(t); }
  }

  // Public Overpass servers are often overloaded, so race all mirrors and take the first good answer.
  async function overpass(query) {
    const ctls = [];
    const attempts = OVERPASS.map(async (ep) => {
      const ctl = new AbortController();
      ctls.push(ctl);
      const t = setTimeout(() => ctl.abort(), 25000);
      try {
        const r = await fetch(ep, {
          method: 'POST', signal: ctl.signal,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(query),
        });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const j = await r.json();
        if (!j || !Array.isArray(j.elements)) throw new Error('Bad response');
        return j;
      } finally { clearTimeout(t); }
    });
    try {
      const j = await Promise.any(attempts);
      ctls.forEach((c) => c.abort());
      return j;
    } catch (e) {
      throw new Error('all OpenStreetMap servers are busy, try again shortly');
    }
  }

  async function geocode(q) {
    const key = 'geo:' + q.trim().toLowerCase();
    const hit = FF.store.cacheGet(key, 30 * DAY);
    if (hit) return hit;
    const j = await fetchJson('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=' + encodeURIComponent(q));
    if (!j.length) throw new Error('Location not found');
    const out = {
      lat: +j[0].lat, lon: +j[0].lon,
      label: String(j[0].display_name).split(',').slice(0, 2).join(',').trim(),
    };
    FF.store.cacheSet(key, out);
    return out;
  }

  function locate() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) return reject(new Error('Geolocation not supported'));
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude, label: 'My location' }),
        (e) => reject(new Error(e.code === 1 ? 'Location permission denied' : 'Could not get location')),
        { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 }
      );
    });
  }

  async function courses(lat, lon, radiusMi) {
    const key = `courses:${lat.toFixed(2)},${lon.toFixed(2)},${radiusMi}`;
    const hit = FF.store.cacheGet(key, 7 * DAY);
    if (hit) return hit;

    const r = Math.round(radiusMi * 1609.34);
    const q = `[out:json][timeout:25];(
      node["leisure"="golf_course"](around:${r},${lat},${lon});
      way["leisure"="golf_course"](around:${r},${lat},${lon});
      relation["leisure"="golf_course"](around:${r},${lat},${lon});
    );out center tags;`;
    let j;
    try { j = await overpass(q); }
    catch (e) {
      const stale = FF.store.cacheGet(key, Infinity); // expired cache beats nothing
      if (stale) return stale;
      throw e;
    }

    const out = [];
    for (const el of j.elements || []) {
      const t = el.tags || {};
      const clat = el.lat != null ? el.lat : el.center && el.center.lat;
      const clon = el.lon != null ? el.lon : el.center && el.center.lon;
      if (!t.name || clat == null || clon == null) continue;
      // de-duplicate (OSM often has several polygons / a node per course)
      if (out.some((o) => o.name.toLowerCase() === t.name.toLowerCase() && FF.miles(o.lat, o.lon, clat, clon) < 1.5)) continue;
      const street = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ');
      out.push({
        id: `osm-${el.type}-${el.id}`,
        name: t.name, lat: clat, lon: clon,
        website: httpOnly(t.website || t['contact:website'] || t.url),
        phone: t.phone || t['contact:phone'] || '',
        addr: [street, t['addr:city']].filter(Boolean).join(', '),
        holes: parseInt(t.holes, 10) || null,
      });
    }
    FF.store.cacheSet(key, out);
    return out;
  }

  const httpOnly = (u) => (/^https?:\/\//i.test(u || '') ? u : u && /^[\w.-]+\.[a-z]{2,}/i.test(u) ? 'https://' + u : '');

  const hm = (s) => { const p = s.split('T')[1].split(':'); return +p[0] * 60 + +p[1]; };

  async function weather(lat, lon, date) {
    const diff = Math.round((new Date(date + 'T12:00:00') - new Date(FF.todayStr() + 'T12:00:00')) / DAY);
    if (diff < 0 || diff > 15) return null;
    const key = `wx:${lat.toFixed(1)},${lon.toFixed(1)},${date}`;
    const hit = FF.store.cacheGet(key, 30 * 60 * 1000);
    if (hit) return hit;
    const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon +
      '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,wind_speed_10m_max,sunrise,sunset' +
      '&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto&start_date=' + date + '&end_date=' + date;
    const j = await fetchJson(url, null, 10000);
    const d = j.daily;
    if (!d || !d.time || !d.time.length) return null;
    const out = {
      code: d.weather_code[0], tmax: d.temperature_2m_max[0], tmin: d.temperature_2m_min[0],
      pop: d.precipitation_probability_max[0] || 0, wind: d.wind_speed_10m_max[0],
      sunrise: hm(d.sunrise[0]), sunset: hm(d.sunset[0]),
    };
    FF.store.cacheSet(key, out);
    return out;
  }

  FF.geo = { geocode, locate, courses, weather };
})();

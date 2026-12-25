/* Small shared helpers. Plain scripts (no modules) so the site also works from file://. */
(function () {
  const FF = (window.FF = window.FF || {});

  FF.$ = (s, r = document) => r.querySelector(s);
  FF.$$ = (s, r = document) => Array.from(r.querySelectorAll(s));

  FF.esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  FF.pad = (n) => String(n).padStart(2, '0');

  FF.fmtMin = (m) => {
    const h = Math.floor(m / 60), mm = m % 60;
    return `${((h + 11) % 12) + 1}:${FF.pad(mm)} ${h >= 12 ? 'PM' : 'AM'}`;
  };
  FF.fmtMoney = (n) => '$' + Math.round(n);

  FF.todayStr = () => {
    const d = new Date();
    return `${d.getFullYear()}-${FF.pad(d.getMonth() + 1)}-${FF.pad(d.getDate())}`;
  };
  FF.addDays = (s, n) => {
    const d = new Date(s + 'T12:00:00');
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${FF.pad(d.getMonth() + 1)}-${FF.pad(d.getDate())}`;
  };
  FF.dow = (s) => new Date(s + 'T12:00:00').getDay();
  FF.fmtDate = (s) =>
    new Date(s + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
  FF.nowMin = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };

  // great-circle distance in miles
  FF.miles = (lat1, lon1, lat2, lon2) => {
    const R = 3958.8, r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r, dLon = (lon2 - lon1) * r;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(a));
  };

  // deterministic hash + PRNG (used by the sample-data generator)
  FF.hash = (s) => {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  };
  FF.rng = (a) => () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  FF.median = (arr) => {
    if (!arr.length) return null;
    const s = arr.slice().sort((a, b) => a - b), m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };

  FF.debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  let toastTimer;
  FF.toast = (msg) => {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  };

  FF.download = (filename, text, type) => {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
})();

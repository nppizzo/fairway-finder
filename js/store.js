/* localStorage wrapper: settings, cached API responses, and pinned (saved) courses. */
(function () {
  const FF = window.FF;
  const P = 'ff:';

  FF.store = {
    get(k, d) {
      try { const v = localStorage.getItem(P + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; }
    },
    set(k, v) {
      try { localStorage.setItem(P + k, JSON.stringify(v)); } catch (e) { /* quota / private mode */ }
    },
    del(k) { try { localStorage.removeItem(P + k); } catch (e) {} },
    cacheGet(k, ttlMs) {
      const e = this.get('c:' + k, null);
      return e && Date.now() - e.t < ttlMs ? e.v : null;
    },
    cacheSet(k, v) { this.set('c:' + k, { t: Date.now(), v }); },
    clearCache() {
      try {
        Object.keys(localStorage).filter((k) => k.startsWith(P + 'c:')).forEach((k) => localStorage.removeItem(k));
      } catch (e) {}
    },
  };

  // Pinned courses are stored as full snapshots so they still show (and map) offline.
  FF.pins = {
    all() { return FF.store.get('pins', {}); },
    list() { return Object.values(this.all()); },
    has(id) { return !!this.all()[id]; },
    count() { return Object.keys(this.all()).length; },
    toggle(course) {
      const all = this.all();
      let pinned;
      if (all[course.id]) { delete all[course.id]; pinned = false; }
      else {
        all[course.id] = {
          id: course.id, name: course.name, lat: course.lat, lon: course.lon,
          website: course.website || '', phone: course.phone || '', addr: course.addr || '', holes: course.holes || null,
          savedAt: Date.now(),
        };
        pinned = true;
      }
      FF.store.set('pins', all);
      return pinned;
    },
    merge(obj) {
      const all = this.all();
      let n = 0;
      Object.values(obj || {}).forEach((c) => {
        if (c && c.id && c.name && isFinite(c.lat) && isFinite(c.lon) && !all[c.id]) { all[c.id] = c; n++; }
      });
      FF.store.set('pins', all);
      return n;
    },
  };
})();

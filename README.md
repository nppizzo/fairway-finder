# Fairway Finder

An ad-free golf tee-time finder. The website is plain static HTML/CSS/JS (hosted on GitHub Pages). Live tee times come from one small **Cloudflare Worker** that the page calls on demand, so it works for **any location**.

```
Browser (GitHub Pages) ──► Cloudflare Worker ──► booking engine API (TeeItUp)
        │                       resolves each course → its booking system, fetches times, adds CORS
        └─► OpenStreetMap (courses, map, search) · Open-Meteo (weather)
```

## Setup (about 10 minutes, all free)

### 1. Deploy the Worker
1. Make a free account at <https://dash.cloudflare.com> → **Workers & Pages → Create → Create Worker** → name it e.g. `fairway-finder-proxy` → **Deploy**.
2. Click **Edit code**, delete the sample, paste the whole of [worker/worker.js](worker/worker.js), then **Deploy**.
3. **Settings → Variables and secrets → Add** a text variable:
   `ALLOWED_ORIGINS` = `https://YOUR-USERNAME.github.io,http://localhost:8000`
   (the sites allowed to use your proxy; leave it out or use `*` to allow anyone — not recommended).
4. Copy the Worker URL (looks like `https://fairway-finder-proxy.<you>.workers.dev`).

CLI alternative (needs Node): `cd worker && npx wrangler deploy` (edit [worker/wrangler.toml](worker/wrangler.toml) first).

### 2. Point the site at it
Put the URL in [js/config.js](js/config.js):
```js
window.FF_CONFIG = { workerUrl: 'https://fairway-finder-proxy.<you>.workers.dev' };
```
(Or paste it into the app's **⚙️ Settings → Cloudflare Worker URL**, which also has a *Test connection* button.)

### 3. Publish the site
Push to GitHub, then **Settings → Pages → Deploy from a branch → `main` / root**. Site: `https://<you>.github.io/<repo>/`.

Local preview: `python -m http.server 8000` and open <http://localhost:8000>.

## How live lookups work
1. You search a place. The browser lists nearby courses from OpenStreetMap.
2. For the nearest ~40, it calls the Worker's `/resolve` (course name, location, website). The Worker finds which TeeItUp "alias" the course books through, by scanning the course's website for a booking link and by guessing from its name. A match only counts if the booking API returns a course within 1.5 miles of where OpenStreetMap places it.
3. For matches it calls `/teetimes` for the chosen day. Prices and times stream into the page as they arrive.
4. Resolutions are cached in your browser (30 days if found, 7 if not), so repeat searches are fast and cheap.

Courses on other systems show a note and a link to the course's website instead of times.

### Worker API
| Endpoint | Returns |
|---|---|
| `GET /health` | `{ ok: true }` |
| `GET /resolve?name=&lat=&lon=&website=` | `{ alias, bookHost, facilities }` or `{ alias: null }` |
| `GET /teetimes?alias=&date=YYYY-MM-DD` | `{ updated, facilities, slots:[{facilityId,start,price,holes,players,url}] }` (`start` is course-local time) |

## Limits & caveats
* **Unofficial API.** TeeItUp's endpoint is undocumented; it can change or start blocking at any time, and using it automatically may conflict with its terms. Keep this personal and low-volume.
* **Only TeeItUp so far** (the most common system among public courses near Chicago; coverage elsewhere is untested). Other engines (EZLinks, Chronogolf, foreUP, CPS.golf…) need their own resolver + normalizer in `worker/worker.js`.
* "Resolved to TeeItUp" means the course is listed there, not guaranteed it takes bookings there. A course listed but not actually selling will just show no times.
* Prices are the booking API's advertised green fee (it reports cents); taxes and fees may differ at checkout.
* **Free-tier headroom:** Cloudflare Workers free plan = 100,000 requests/day. A first search uses up to ~80 requests; later searches mostly just `/teetimes`.
* Anyone who learns your Worker URL can call it unless `ALLOWED_ORIGINS` is restricted (a browser-only guard). For stronger protection add a Cloudflare rate-limiting rule.
* OpenStreetMap's public Overpass servers are sometimes overloaded; the app tries three mirrors and falls back to cached results.

## Features
* **Search** by city/zip/address or GPS; radius 5–40 mi.
* **Filters:** date (‹ › stepping), players, time window + presets, 9/18 holes, max $/player, deals only, sort.
* **Map** (Leaflet/OSM): price-labelled pins for times / deal / saved / none; tap a pin for times, directions, website, save.
* **Deals tab:** below the course's usual rate, or cheaper on one site than another for the same tee time.
* **Saved courses** (⭐): kept in `localStorage`, usable offline, exportable/importable as JSON.
* **Booking links** straight to the course's TeeItUp page for that date.
* **Extras:** weather + "golf score", add-to-calendar (.ics), directions, shareable search URLs, dark mode, installable PWA with offline shell, optional sample data, optional extra JSON feeds.

## Files
`index.html` · `css/` · `js/{config,util,store,geo,providers,app}.js` · `sw.js` · `manifest.webmanifest` · `worker/{worker.js,wrangler.toml}`

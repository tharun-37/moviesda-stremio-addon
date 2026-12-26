# Moviesda Stremio Addon

Stream Tamil movies and web series from Moviesda in Stremio. Everyone uses one shared install URL and one owner-controlled domain. There is no per-user domain configuration.

## Hosted install

- **One shared install page:** <https://moviesda-stremio-addon.onrender.com/>
- **Direct manifest:** <https://moviesda-stremio-addon.onrender.com/manifest.json>

The install page shows the domain currently in use and has a single "Install in Stremio" button for all users. After installing, Moviesda streams appear under normal Stremio/Cinemeta movie and series search results, like Torrentio.

## Change the domain for everyone

Edit [`domain.json`](https://github.com/tharun-37/moviesda-config/blob/main/domain.json) in the public `moviesda-config` repo and commit to `main`:

```json
{ "domain": "moviesda37.com" }
```

Every addon instance re-reads that file every 30 seconds. Existing Stremio movie IDs are rewritten to the new domain automatically, so users do not need to reinstall.

There is no per-user override. `/configure` redirects back to the shared install page so everyone gets the same addon URL.

## Run locally

```pwsh
cd D:\Codings\Stremio\moviesda-addon
npm install
npm start
```

Then open <http://localhost:7000/>.

Environment variables:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (Render sets this automatically; default `7000`) |
| `GLOBAL_CONFIG_URL` | URL of the public domain JSON |
| `MOVIESDA_DOMAIN` | Fallback domain if the JSON cannot be fetched |

## Deploy on Render

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/tharun-37/moviesda-stremio-addon)

The repo includes `render.yaml`. Click the button (or in Render choose **New → Blueprint** and point it at this repository). It creates a free Node web service with `/health` checks and the correct `GLOBAL_CONFIG_URL`.

You'll need to be signed into Render. Once it is live, give users the `onrender.com` URL shown on the service page; after a custom domain is added in Render, update the links at the top of this README.

## How search and streams work

Brave search was removed because it was inaccurate and rate-limited. The addon builds its own index from:

1. `https://<domain>/sitemap.xml` (~506 entries)
2. `https://<domain>/tamil-latest-updates/`
3. `https://<domain>/tamil-movies/a/` … `/z/`

That is ~900 titles, cached in memory for 6 hours and persisted to `index-<domain>.json`.

Like Torrentio, the addon's stream handler accepts Cinemeta/IMDb IDs (`tt...`). When Stremio asks for streams for a movie or series you found in normal search, the addon reads the Cinemeta title/year, finds the matching Moviesda page in its local index, and returns direct streams. Custom `moviesda:` IDs from the addon's own catalogs still work too.

Streams follow the site's folder chain down to a direct MP4 and are returned highest quality first (1080p → 720p → 480p → 360p). Host links are time-limited; reopening the stream list generates fresh ones.

# Moviesda Stremio Addon

Stream Tamil movies and web series from Moviesda in Stremio. Everyone using the hosted addon follows one owner-controlled domain, while individual users can still override it if they want.

## Hosted install

- **Install page:** <https://moviesda-stremio-addon.onrender.com/>
- **Manifest (direct):** <https://moviesda-stremio-addon.onrender.com/manifest.json>
- **Custom-domain form:** <https://moviesda-stremio-addon.onrender.com/configure>

The install page shows the domain currently in use and has a one-click "Install in Stremio" button.

## Change the domain for everyone

Edit [`domain.json`](https://github.com/tharun-37/moviesda-config/blob/main/domain.json) in the public `moviesda-config` repo and commit to `main`:

```json
{ "domain": "moviesda37.com" }
```

Every addon instance re-reads that file every 30 seconds. Existing Stremio movie IDs are rewritten to the new domain automatically, so users do not need to reinstall.

Users who entered their own domain in `/configure` keep their override.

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

That is ~900 titles, cached in memory for 6 hours and persisted to `index-<domain>.json`. Streams follow the site's folder chain down to a direct MP4 and are returned highest quality first (1080p → 720p → 480p → 360p). Host links are time-limited; reopening the stream list generates fresh ones.

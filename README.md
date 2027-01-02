# Moviesda + IsaiDub Addon (Stremio & Nuvio)

One shared install URL for all users, with one owner-controlled global config. There is no per-user domain configuration. A single `main` branch serves both Stremio and Nuvio.

## Hosted install

- **One shared install page:** <https://moviesda-addon.liveme.page/>
- **Stremio manifest:** <https://moviesda-addon.liveme.page/manifest.json>
- **Nuvio manifest:** <https://moviesda-addon.liveme.page/nuvio/manifest.json>
- **VyseTV addon:** <https://moviesda-addon.liveme.page/vysetv/repo.json> (add in VyseTV Settings → Addons → Add addon by URL)

The install page shows the domains currently in use and has a single "Install in Stremio" button for all users. After installing, Moviesda/IsaiDub streams appear under normal Stremio/Cinemeta movie and series search results, like Torrentio.

The VyseTV addon includes both plugins:
1. **Moviesda + IsaiDub** — Tamil originals & Tamil dubbed movies (domain rotation via shared `moviesda-config`)
2. **5MovieRulz Tamil** — Tamil-only from 5movierulz.equipment (magnet/torrent streams via Stremio's WebTorrent)

## Change domains for everyone

Edit [`config.json`](https://github.com/tharun-37/moviesda-config/blob/main/config.json) in the public `moviesda-config` repo and commit to `main`:

```json
{
  "domain": "moviesda38.com",
  "dubbedDomain": "isaidubmovies.com",
  "latestYear": 2026,
  "latestUrl": "/moviesda-tamil-movies-2026/"
}
```

Every addon instance re-reads that file about once a minute (GitHub API with ETag first, then raw/jsDelivr fallbacks). Existing Stremio/Cinemeta IDs and saved `moviesda:`/`isaidub:` IDs are rewritten to the current domains automatically, so users do not need to reinstall.

There is no per-user override. `/configure` redirects back to the shared install page so everyone gets the same addon URL.

## Deploy on liveme.dev (free, no credit card)

1. Create a free account at <https://liveme.dev/register> and choose your `<name>.liveme.page` address.
2. Connect the GitHub repository `tharun-37/moviesda-stremio-addon`, branch `main` (dashboard → GitHub, or via the liveme MCP tool `liveme_git_connect`), and add the GitHub `push` webhook using the payload URL and secret shown on liveme's Deploys page. Every push to `main` then auto-deploys.
3. Set these app environment variables in the liveme dashboard (or with `liveme_env_set`):

| Variable | Value |
| --- | --- |
| `PUBLIC_BASE_URL` | `https://moviesda-addon.liveme.page` (must match your real address, so `/media/...` stream links resolve back to this host) |
| `ADDON_FLAVOR` | `stremio` (the same instance also serves `/nuvio/*`) |
| `GLOBAL_CONFIG_URL` | `https://raw.githubusercontent.com/tharun-37/moviesda-config/main/config.json` |

`liveme.json` sets the start command (`node index.js`). Free plan includes 10 TB/month bandwidth and 1 running Node.js app.

4. Set the GitHub repository variable `LIVEME_BASE_URL` to `https://moviesda-addon.liveme.page` so the keepalive workflow pings `/health` every 10 minutes.
5. Verify `https://moviesda-addon.liveme.page/health`, `/manifest.json`, `/nuvio/manifest.json`, then give out the shared install link. No user reinstall is needed if the address never changes.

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
| `PORT` | HTTP port (set automatically by the host; default `7000`) |
| `PUBLIC_BASE_URL` | Public HTTPS origin used when minting `/media/...` stream URLs |
| `ADDON_FLAVOR` | `stremio` (default) or `nuvio` |
| `GLOBAL_CONFIG_URL` | URL of the public domain JSON |
| `MOVIESDA_DOMAIN` | Fallback domain if the JSON cannot be fetched |
| `MEDIA_PROXY_RELAY` | `1` enables resumable byte-relaying `/relay/...` proxy (for paid/high-bandwidth hosts); default `/media/...` returns a `302` to a freshly minted CDN URL |

## How search and streams work

Brave search was removed because it was inaccurate and rate-limited. The addon builds its own index from:

1. `https://<domain>/sitemap.xml`
2. `https://<domain><latestUrl>` (yearly archive, in site order)
3. `https://<domain>/tamil-movies/a/` … `/z/`
4. IsaiDub dubbed catalog from `dubbedDomain`

The index is cached in memory and persisted to `index-*.json`, with scheduled auto-refresh.

Like Torrentio, the stream handler accepts Cinemeta/IMDb IDs (`tt...`) plus `moviesda:` and `isaidub:` IDs from the addon's own catalogs. Series `meta` returns a season/episode `videos` list; selecting an episode resolves that episode's streams, while the base series ID returns no streams.

Streams follow the site's folder chain down to a direct MP4 and are returned highest quality first (1080p → 720p → 480p → 360p). Upstream CDN links expire after roughly 5 minutes, so every `/media/:key/:idx` play/seek/retry returns a `302` to a freshly minted, probed CDN URL (a few hundred bytes per request, avoiding the bandwidth blowup of byte-relaying).

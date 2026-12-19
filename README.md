# Moviesda + IsaiDub for Nuvio

Local-only Nuvio addon. It uses the Nuvio/Stremio-compatible addon protocol and the same Moviesda + IsaiDub catalogs and stream resolver as the Stremio addon.

Nothing here is published or deployed.

## Run

```powershell
cd D:\Codings\Stremio\moviesda-nuvio-addon
npm start
```

Open `http://localhost:7101/` for the install page.

## Addon URL

- Manifest: `http://localhost:7101/manifest.json`
- Nuvio deep link: `nuvio://localhost:7101/manifest.json`

## Catalogs

- Moviesda Latest Movies
- Moviesda Latest Series
- Moviesda Search
- Moviesda Series Search
- IsaiDub Movies
- IsaiDub Series
- IsaiDub Search
- IsaiDub Series Search

## Verify

```text
/manifest.json
/catalog/movie/moviesda-latest.json
/catalog/series/moviesda-latest-series.json
/catalog/movie/dubbed-latest.json
/catalog/series/dubbed-latest-series.json
/catalog/movie/dubbed-search/search=avengers.json
/meta/movie/{encoded id}.json
/stream/movie/{encoded id}.json
```

Nuvio requirements implemented: top-level `types`, object-form catalog extras, Nuvio `skip` paging, CORS on every response, `Cache-Control` headers, and URL-decoded path IDs via the addon router.

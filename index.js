const { addonBuilder } = require('stremio-addon-sdk');
const got = require('got').default;
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const express = require('express');
const getRouter = require('stremio-addon-sdk/src/getRouter');
const { getGlobalDomain, getGlobalConfig, CONFIG_URL } = require('./globalConfig');

// ============ CONFIGURATION ============
const DEFAULT_DOMAIN = 'moviesda37.com';
const DUBBED_DOMAIN = 'isaidub.green';
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';

// In-memory cache
const cache = new Map();
const CACHE_TTL = Number(process.env.CACHE_TTL_MINUTES || 10) * 60 * 1000; // default 10 minutes
const INDEX_TTL = CACHE_TTL; // in-memory catalog freshness
const INDEX_CACHE_TTL = 1000 * 60 * 60 * 24 * 7; // 7 days (file fallback only)
const INDEX_CACHE_VERSION = 'v3'; // bump to invalidate old cached index files
const AUTO_REFRESH_MS = Number(process.env.CATALOG_REFRESH_MINUTES || 15) * 60 * 1000;

// ============ UTILITIES ============
function getCache(key, ttl = CACHE_TTL) {
    const entry = cache.get(key);
    if (entry && Date.now() - entry.time < ttl) {
        return entry.data;
    }
    cache.delete(key);
    return null;
}

function setCache(key, data) {
    cache.set(key, { data, time: Date.now() });
}

const DEBUG_TIMING = process.env.DEBUG_TIMING === '1';
function timing(label, startedAt) {
    if (DEBUG_TIMING) console.log(`TIMING ${label}: ${Date.now() - startedAt}ms`);
}

// Collapse simultaneous requests for the same URL into one network call.
const inflight = new Map();

async function cachedRequest(key, ttl, fn) {
    const cached = getCache(key, ttl);
    if (cached !== null) return cached;
    if (inflight.has(key)) return inflight.get(key);

    const promise = (async () => {
        const value = await fn();
        setCache(key, value);
        return value;
    })().finally(() => inflight.delete(key));

    inflight.set(key, promise);
    return promise;
}

async function mapLimit(items, limit, fn) {
    const results = new Array(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index], index);
        }
    }));
    return results;
}

function extractDomain(url) {
    try {
        return new URL(url).hostname.replace('www.', '');
    } catch {
        return null;
    }
}

// Movie IDs saved in Stremio contain the domain that was current when they were
// added. When the owner changes the global domain, rewrite those old IDs so
// existing users keep working without reinstalling.
function rewriteMovieUrl(rawUrl, targetDomain) {
    try {
        const url = new URL(rawUrl);
        if (/moviesda/i.test(url.hostname) && url.hostname !== targetDomain) {
            url.hostname = targetDomain;
            return url.href;
        }
    } catch { /* not a full URL - leave it alone */ }
    return rawUrl;
}

function resolveUrl(href, baseUrl) {
    if (href.startsWith('http')) return href;
    if (href.startsWith('/')) {
        const domain = extractDomain(baseUrl) || DEFAULT_DOMAIN;
        return `https://${domain}${href}`;
    }
    return new URL(href, baseUrl).href;
}

function parseQualityFromText(text) {
    const match = text.match(/(\d{3,4}p)/i);
    if (match) return match[1].toLowerCase();
    if (text.toLowerCase().includes('original')) return 'original';
    if (text.toLowerCase().includes('hd')) return 'hd';
    return null;
}

function qualityScore(quality) {
    if (!quality) return 0;
    const q = quality.toLowerCase();
    if (q.includes('2160') || q.includes('4k')) return 5;
    if (q.includes('1080')) return 4;
    if (q.includes('720')) return 3;
    if (q.includes('480')) return 2;
    if (q.includes('360')) return 1;
    if (q.includes('original')) return 4;
    return 0;
}

function mapQuality(quality) {
    if (!quality) return 'HD';
    const q = quality.toLowerCase();
    if (q.includes('2160') || q.includes('4k')) return '4K';
    if (q.includes('1080')) return '1080p';
    if (q.includes('720')) return '720p';
    if (q.includes('480')) return '480p';
    if (q.includes('360')) return '360p';
    if (q.includes('original')) return '1080p';
    return 'HD';
}

// Parse title and year from URL slug
function parseSlug(slug) {
    // e.g., "anakapalli-2026-tamil-movie" or "bigg-boss-2026-tamil-web-series"
    let cleaned = slug.replace(/\/$/, '');
    
    // Extract year
    const yearMatch = cleaned.match(/-(\d{4})(?:-|$)/);
    const year = yearMatch ? yearMatch[1] : null;
    
    // Remove type suffixes
    cleaned = cleaned
        .replace(/-tamil-web-series.*$/i, '')
        .replace(/-tamil-movie.*$/i, '')
        .replace(/-web-series.*$/i, '')
        .replace(/-movie.*$/i, '')
        .replace(/-original.*$/i, '')
        .replace(new RegExp(`-${year}.*$`), '')
        .replace(/-/g, ' ');
    
    // Capitalize words
    const title = cleaned.replace(/\b\w/g, l => l.toUpperCase()).trim();
    
    return { title, year };
}

// ============ FETCH ============
const USER_AGENTS = [
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
];

async function fetchHTML(url, timeoutMs = 30000) {
    const ua = USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
    const response = await got(url, {
        headers: {
            'User-Agent': ua,
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
        },
        timeout: { request: timeoutMs },
        followRedirect: true,
        retry: timeoutMs >= 30000 ? { limit: 2, statusCodes: [500, 502, 503, 504] } : { limit: 0 },
    });
    return response.body;
}

// ============ MOVIE INDEX (from sitemap + A-Z listings + latest) ============
function addMovieToList(movies, url, domain, poster = '') {
    if (!url.includes(domain)) return false;
    
    const slug = url.replace(`https://${domain}/`, '').replace(/\/$/, '');
    // Only movie/web-series pages
    if (!slug.includes('-tamil-movie') && !slug.includes('-web-series') && !slug.includes('-tamil-web-series')) return false;
    if (slug.includes('latest-updates') || slug.includes('tamil-movies/')) return false;
    
    const { title, year } = parseSlug(slug);
    if (!title || title.length < 2) return false;
    
    // Avoid duplicates
    if (movies.some(m => m.slug === slug.toLowerCase())) return false;
    
    movies.push({
        id: `moviesda:${url}`,
        type: slug.includes('web-series') ? 'series' : 'movie',
        name: title,
        releaseInfo: year,
        url: url,
        slug: slug.toLowerCase(),
        titleLower: title.toLowerCase(),
        poster: poster,
    });
    return true;
}

async function buildIndexFromListPage(movies, pageUrl, domain) {
    try {
        const html = await fetchHTML(pageUrl);
        const $ = cheerio.load(html);
        // Latest updates: <a class="green" href="/slug/">
        // A-Z pages: <div class="f"><a href="/slug/">
        $('.f a[href*="-movie/"], .f a[href*="-web-series/"], a.green[href*="-movie/"], a.green[href*="-web-series/"]').each((i, el) => {
            const href = $(el).attr('href');
            if (href) addMovieToList(movies, resolveUrl(href, pageUrl), domain);
        });
    } catch (err) {
        console.error(`Failed to fetch ${pageUrl}: ${err.message}`);
    }
}

async function buildIndexFromYearlyArchive(movies, pageUrl, domain, maxPages = 5) {
    let currentPage = 1;
    let totalPages = 1;
    
    while (currentPage <= totalPages && currentPage <= maxPages) {
        const url = currentPage === 1 ? pageUrl : `${pageUrl}?page=${currentPage}`;
        
        try {
            const html = await fetchHTML(url);
            const $ = cheerio.load(html);
            
            // Yearly archive: <a href="/slug/" class="movie-item"> containing <img src="..." class="movie-poster">
            $('a.movie-item[href*="-movie/"], a.movie-item[href*="-web-series/"]').each((i, el) => {
                const $el = $(el);
                const href = $el.attr('href');
                const poster = $el.find('img.movie-poster').attr('src') || '';
                if (href) addMovieToList(movies, resolveUrl(href, url), domain, poster);
            });
            
            // Check for pagination on first page
            if (currentPage === 1) {
                const paginationLinks = $('.pagination a[href*="?page="]');
                if (paginationLinks.length > 0) {
                    // Get the highest page number from pagination
                    const pages = paginationLinks.map((i, el) => {
                        const href = $(el).attr('href') || '';
                        const match = href.match(/\?page=(\d+)/);
                        return match ? parseInt(match[1]) : 1;
                    }).get();
                    totalPages = Math.max(...pages);
                }
            }
            
            currentPage++;
        } catch (err) {
            console.error(`Failed to fetch ${url}: ${err.message}`);
            break;
        }
    }
}

async function buildDubbedIndex(movies, domain) {
    // Fetch from isaidub.green - Tamil All Dubbed Movies page
    const pageUrl = `https://${domain}/tamil-dubbed-hollywood-movies/`;
    let currentPage = 1;
    let totalPages = 1;
    
    while (currentPage <= totalPages && currentPage <= 5) {
        const url = currentPage === 1 ? pageUrl : `${pageUrl}?page=${currentPage}`;
        
        try {
            const html = await fetchHTML(url);
            const $ = cheerio.load(html);
            
            // Dubbed movies: <a href="/movie/slug/" class="movie-item">
            $('a.movie-item[href*="/movie/"]').each((i, el) => {
                const $el = $(el);
                const href = $el.attr('href');
                const poster = $el.find('img').attr('src') || '';
                if (href) {
                    const fullUrl = resolveUrl(href, url);
                    const slug = fullUrl.replace(`https://${domain}/`, '').replace(/\/$/, '');
                    
                    // Only add if it's a dubbed movie or series
                    if (slug.includes('-tamil-dubbed-movie') || slug.includes('-tamil-dubbed-web-series')) {
                        // Strip "movie/" prefix for isaidub.green URLs
                        const cleanSlug = slug.replace(/^movie\//, '');
                        const { title, year } = parseSlug(cleanSlug);
                        if (title && title.length >= 2) {
                            // Avoid duplicates
                            if (!movies.some(m => m.slug === slug.toLowerCase())) {
                                movies.push({
                                    id: `isaidub:${fullUrl}`,
                                    type: slug.includes('-tamil-dubbed-web-series') ? 'series' : 'movie',
                                    name: title,
                                    releaseInfo: year,
                                    url: fullUrl,
                                    slug: slug.toLowerCase(),
                                    titleLower: title.toLowerCase(),
                                    poster: poster.startsWith('http') ? poster : (poster ? `https://${domain}${poster}` : ''),
                                });
                            }
                        }
                    }
                }
            });
            
            // Check for pagination on first page
            if (currentPage === 1) {
                const paginationLinks = $('.pagination a[href*="?page="]');
                if (paginationLinks.length > 0) {
                    const pages = paginationLinks.map((i, el) => {
                        const href = $(el).attr('href') || '';
                        const match = href.match(/\?page=(\d+)/);
                        return match ? parseInt(match[1]) : 1;
                    }).get();
                    totalPages = Math.max(...pages);
                }
            }
            
            currentPage++;
        } catch (err) {
            console.error(`Failed to fetch ${url}: ${err.message}`);
            break;
        }
    }
}

function getIndexPath(domain) {
    return path.join(__dirname, `index-${domain.replace(/[^a-z0-9.-]/gi, '_')}-${INDEX_CACHE_VERSION}.json`);
}

async function refreshCatalogCaches(reason = 'scheduled') {
    const startedAt = Date.now();
    try {
        const config = await getGlobalConfig().catch(() => ({ domain: DEFAULT_DOMAIN, latestUrl: '/moviesda-tamil-movies-2026/' }));
        // Remove persisted index file so next getMovieIndex rebuilds from site
        try { fs.rmSync(getIndexPath(config.domain || DEFAULT_DOMAIN), { force: true }); } catch {}
        const domain = config.domain || DEFAULT_DOMAIN;
        const latestUrl = config.latestUrl || '/moviesda-tamil-movies-2026/';
        for (const key of Array.from(cache.keys())) {
            if (key.startsWith('index:') || key.startsWith('latest:') || key.startsWith('search:') || key.startsWith('dubbed-search:') || key.startsWith('dubbed:latest:')) {
                cache.delete(key);
            }
        }
        await getMovieIndex(domain, latestUrl);
        console.log(`[cache] refreshed catalogs (${reason}) in ${Date.now() - startedAt}ms`);
    } catch (err) {
        console.error('[cache] refresh failed:', err && err.message || err);
    }
}

let _autoRefreshStarted = false;
function scheduleAutoRefresh() {
    if (_autoRefreshStarted) return;
    _autoRefreshStarted = true;
    setInterval(() => { refreshCatalogCaches('interval').catch(() => {}); }, AUTO_REFRESH_MS).unref?.();
    console.log(`[cache] auto refresh every ${Math.round(AUTO_REFRESH_MS / 60000)} minutes`);
}

async function getMovieIndex(domain, latestUrl = '/moviesda-tamil-movies-2026/') {
    const cacheKey = `index:${domain}:${INDEX_CACHE_VERSION}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.time < INDEX_TTL) {
        return cached.data;
    }

    // Persisted index: survives restarts and avoids rebuilding on every launch
    try {
        const saved = JSON.parse(fs.readFileSync(getIndexPath(domain), 'utf8'));
        const savedMovies = saved.movies;
        // New format: { movies: [...], latestMovies: [...] }
        // Old format: [...] (array directly)
        if (Array.isArray(savedMovies)) {
            // Old format - reconstruct latestMovies from the array
            // We can't know which were from latest-updates, so use year >= 2025 as proxy
            const latestMovies = savedMovies.filter(m => m.releaseInfo && parseInt(m.releaseInfo) >= 2025);
            const result = { movies: savedMovies, latestMovies };
            if (savedMovies.length > 100 && Date.now() - saved.time < INDEX_CACHE_TTL) { // file fallback only
                cache.set(cacheKey, { data: result, time: saved.time });
                console.log(`Loaded ${savedMovies.length} movies from cached index (legacy format)`);
                return result;
            }
        } else if (savedMovies && savedMovies.movies && savedMovies.movies.length > 100 && Date.now() - saved.time < INDEX_CACHE_TTL) { // file fallback only
            // New format
            cache.set(cacheKey, { data: savedMovies, time: saved.time });
            console.log(`Loaded ${savedMovies.movies.length} movies from cached index`);
            return savedMovies;
        }
    } catch { /* no cache yet */ }

    console.log(`Building movie index for ${domain}...`);
    const movies = [];
    const latestMovies = []; // dedicated array from latest-updates page only
    
    // Source 1: sitemap.xml (older movies) - retry in case of throttling
    try {
        for (let attempt = 0; attempt < 3 && movies.length < 100; attempt++) {
            if (attempt > 0) await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
            const xml = attempt === 0
                ? await fetchHTML(`https://${domain}/sitemap.xml`)
                : await got(`https://${domain}/sitemap.xml`, { timeout: { request: 30000 } }).then(r => r.body);
            const $xml = cheerio.load(xml, { xmlMode: true });
            $xml('url > loc').each((i, el) => { addMovieToList(movies, $xml(el).text().trim(), domain); });
        }
        console.log(`  sitemap: ${movies.length} movies`);
    } catch (err) {
        console.error(`  sitemap failed: ${err.message}`);
    }
    
    // Source 2: yearly archive page — track separately for "Latest" catalogs
    // This page shows movies in the same order as the site's latest section
    const latestPageMovies = [];
    await buildIndexFromYearlyArchive(latestPageMovies, `https://${domain}${latestUrl}`, domain);
    // Merge into main list (avoiding duplicates)
    for (const m of latestPageMovies) {
        if (!movies.some(x => x.slug === m.slug)) movies.push(m);
    }
    latestMovies.push(...latestPageMovies);
    console.log(`  + latest: ${latestPageMovies.length} movies`);
    
    // Source 3: A-Z listing pages (first page of each letter - newest movies)
    const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
    for (const letter of letters) {
        await buildIndexFromListPage(movies, `https://${domain}/tamil-movies/${letter}/`, domain);
    }
    console.log(`  + A-Z: ${movies.length} movies total`);
    
    // Source 4: Dubbed movies from isaidub.green
    const dubbedMovies = [];
    await buildDubbedIndex(dubbedMovies, DUBBED_DOMAIN);
    console.log(`  + dubbed: ${dubbedMovies.length} movies from ${DUBBED_DOMAIN}`);
    
    const result = { movies, latestMovies, dubbedMovies };
    cache.set(cacheKey, { data: result, time: Date.now() });
    try {
        fs.writeFileSync(getIndexPath(domain), JSON.stringify({ time: Date.now(), movies: result }));
    } catch (err) {
        console.error(`  index cache write failed: ${err.message}`);
    }
    return result;
}

// Search the local index
async function searchIndex(query, domain, latestUrl = '/moviesda-tamil-movies-2026/') {
    const indexData = await getMovieIndex(domain, latestUrl);
    const movies = indexData.movies || indexData; // backward compat
    const q = query.toLowerCase().trim();
    
    // Simple fuzzy matching
    const results = movies
        .map(m => {
            let score = 0;
            const nameLower = m.titleLower;
            
            if (nameLower === q) score = 100;
            else if (nameLower.startsWith(q)) score = 80;
            else if (nameLower.includes(q)) score = 60;
            else if (m.slug.includes(q.replace(/\s+/g, '-'))) score = 50;
            else {
                // Word-based matching
                const queryWords = q.split(/\s+/).filter(w => w.length > 2);
                const nameWords = nameLower.split(/\s+/);
                const matches = queryWords.filter(w => nameWords.some(nw => nw.startsWith(w))).length;
                if (matches > 0) score = (matches / queryWords.length) * 40;
            }
            
            return { ...m, score };
        })
        .filter(m => m.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 30);
    
    return results;
}

// ============ CINEMETA (IMDB) MATCHING ============
// Torrentio-style: it has no catalogs of its own; it answers stream requests for
// Cinemeta's tt IDs. We do the same, by mapping a Cinemeta title/year to the
// matching Moviesda page from our local index.
function normalizeTitle(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/\(.*?\)/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function titleMatchScore(metaTitle, metaYear, movie) {
    const a = normalizeTitle(metaTitle);
    const b = normalizeTitle(movie.name);
    if (!a || !b) return 0;

    let score = 0;
    if (a === b) score = 100;
    else if (a.startsWith(b) || b.startsWith(a)) score = 85;
    else if (a.includes(b) || b.includes(a)) score = 75;
    else {
        const aWords = a.split(' ').filter(w => w.length > 2);
        const bWords = new Set(b.split(' ').filter(w => w.length > 2));
        const overlap = aWords.filter(w => bWords.has(w)).length;
        if (!aWords.length) return 0;
        score = (overlap / aWords.length) * 70;
    }

    const yearA = String(metaYear || '').match(/\d{4}/)?.[0];
    const yearB = String(movie.releaseInfo || '').match(/\d{4}/)?.[0];
    if (yearA && yearB) {
        if (yearA === yearB) score += 20;
        else if (Math.abs(Number(yearA) - Number(yearB)) > 1) score -= 30;
    }
    return score;
}

async function getCinemetaMeta(type, imdbId) {
    return cachedRequest(`cinemeta:${type}:${imdbId}`, CACHE_TTL, async () => {
        const types = type === 'series' ? ['series', 'movie'] : ['movie', 'series'];
        for (const candidateType of types) {
            try {
                const response = await got(`${CINEMETA_BASE}/meta/${candidateType}/${imdbId}.json`, {
                    timeout: { request: 8000 },
                    retry: { limit: 0 },
                    headers: { 'User-Agent': 'moviesda-stremio-addon' },
                });
                const meta = JSON.parse(response.body).meta;
                if (meta && meta.name) return meta;
            } catch { /* try the other type */ }
        }
        return null;
    });
}

async function findMoviesdaUrl(type, rawImdbId, domain, latestUrl = '/moviesda-tamil-movies-2026/') {
    const imdbId = String(rawImdbId || '').match(/tt\d+/)?.[0];
    if (!imdbId) return null;

    return cachedRequest(`imdb:${type}:${imdbId}:${domain}`, CACHE_TTL, async () => {
        const meta = await getCinemetaMeta(type, imdbId);
        if (!meta) return null;

        const indexData = await getMovieIndex(domain, latestUrl);
        const movies = indexData.movies || indexData; // backward compat
        let best = null;
        let bestScore = 0;
        for (const movie of movies) {
            if (type && movie.type !== type) continue;
            const score = titleMatchScore(meta.name, meta.releaseInfo || meta.year, movie);
            if (score > bestScore) {
                bestScore = score;
                best = movie;
            }
        }

        const url = bestScore >= 60 ? best.url : null;
        if (url) console.log(`Mapped ${imdbId} (${meta.name}) -> ${url}`);
        return url;
    });
}

function parseEpisodeInfo(text, href = '') {
    const s = String(text || '') + ' ' + String(href || '');
    const seasonMatch = s.match(/season\s*[-_ ]*(\d+)/i) || s.match(/\bS(\d{1,2})\b/i);
    const epMatch = s.match(/epi(?:sode)?\s*[-_ ]*(\d+)/i) || s.match(/\bE(\d{1,3})\b/i) || s.match(/day\s*[-_ ]*(\d+)/i);
    const season = seasonMatch ? parseInt(seasonMatch[1], 10) : 1;
    const episode = epMatch ? parseInt(epMatch[1], 10) : null;
    return { season, episode };
}

function makeEpisodeVideoId(baseId, season, episode, pageUrl, title) {
    return `${baseId}::s${season}e${episode}::${encodeURIComponent(pageUrl)}::${encodeURIComponent(title || '')}`;
}

function parseEpisodeVideoId(id) {
    const m = String(id || '').match(/^(.*)::s(\d+)e(\d+)::([^:]+)(?:::(.*))?$/);
    if (!m) return null;
    return {
        baseId: m[1],
        season: parseInt(m[2], 10),
        episode: parseInt(m[3], 10),
        pageUrl: decodeURIComponent(m[4]),
        title: m[5] ? decodeURIComponent(m[5]) : ''
    };
}

async function collectSeriesEpisodes(seriesUrl, baseId) {
    const seen = new Set();
    const episodes = [];

    async function addEpisodeFromDownloadPage(pageUrl, textHint) {
        const abs = resolveUrl(pageUrl, seriesUrl);
        const info = parseEpisodeInfo(textHint, abs);
        if (!info.episode) return;
        const key = `${info.season}:${info.episode}:${abs}`;
        if (seen.has(key)) return;
        seen.add(key);
        episodes.push({
            id: makeEpisodeVideoId(baseId, info.season, info.episode, abs, textHint),
            title: textHint || `Season ${info.season} Episode ${info.episode}`,
            season: info.season,
            episode: info.episode,
            released: undefined
        });
    }

    const rootLinks = await getFolderLinks(seriesUrl);

    // Moviesda-style: season page directly contains download links
    const rootDownloads = await getDownloadLinks(seriesUrl).catch(() => []);
    for (const dl of rootDownloads) await addEpisodeFromDownloadPage(dl.url, dl.text);

    // Also scan paginated root pages (?page=2..)
    for (let page = 2; page <= 10; page++) {
        const pageUrl = seriesUrl + (seriesUrl.includes('?') ? '&' : '?') + 'page=' + page;
        const dls = await getDownloadLinks(pageUrl).catch(() => []);
        if (!dls.length) break;
        for (const dl of dls) await addEpisodeFromDownloadPage(dl.url, dl.text);
    }

    const seasonLinks = rootLinks.filter(l => /season/i.test(l.text + ' ' + l.url) || /\/movie\/.+-season-\d+/i.test(l.url));
    const leafLinks = seasonLinks.length ? seasonLinks : (rootDownloads.length ? [] : rootLinks);

    for (const seasonLink of leafLinks) {
        const seasonInfo = parseEpisodeInfo(seasonLink.text, seasonLink.url);
        const qualityLinks = await getFolderLinks(seasonLink.url).catch(() => []);
        const candidates = qualityLinks.length ? qualityLinks : [seasonLink];
        const preferred = candidates.find(l => /720p|hd/i.test(l.text + ' ' + l.url))
            || candidates.find(l => /1080p/i.test(l.text + ' ' + l.url))
            || candidates.find(l => /360p/i.test(l.text + ' ' + l.url))
            || candidates[0];
        if (!preferred) continue;
        const dls = await getDownloadLinks(preferred.url).catch(() => []);
        for (const dl of dls) {
            const info = parseEpisodeInfo(dl.text, dl.url);
            const season = info.season || seasonInfo.season || 1;
            const episode = info.episode;
            if (!episode) continue;
            const abs = resolveUrl(dl.url, preferred.url);
            const key = `${season}:${episode}:${abs}`;
            if (seen.has(key)) continue;
            seen.add(key);
            episodes.push({
                id: makeEpisodeVideoId(baseId, season, episode, abs, dl.text),
                title: dl.text || `Season ${season} Episode ${episode}`,
                season,
                episode
            });
        }
        // paginated episode lists
        for (let page = 2; page <= 10; page++) {
            const pageUrl = preferred.url + (preferred.url.includes('?') ? '&' : '?') + 'page=' + page;
            const pdls = await getDownloadLinks(pageUrl).catch(() => []);
            if (!pdls.length) break;
            for (const dl of pdls) {
                const info = parseEpisodeInfo(dl.text, dl.url);
                const season = info.season || seasonInfo.season || 1;
                const episode = info.episode;
                if (!episode) continue;
                const abs = resolveUrl(dl.url, preferred.url);
                const key = `${season}:${episode}:${abs}`;
                if (seen.has(key)) continue;
                seen.add(key);
                episodes.push({ id: makeEpisodeVideoId(baseId, season, episode, abs, dl.text), title: dl.text || `Season ${season} Episode ${episode}`, season, episode });
            }
        }
    }

    // Fallback: if nothing parsed but there are direct downloads, expose as Episode 1..N
    if (!episodes.length && rootDownloads.length) {
        rootDownloads.forEach((dl, idx) => {
            const episode = idx + 1;
            episodes.push({ id: makeEpisodeVideoId(baseId, 1, episode, resolveUrl(dl.url, seriesUrl), dl.text), title: dl.text || `Episode ${episode}`, season: 1, episode });
        });
    }

    episodes.sort((a,b)=> (a.season-b.season) || (a.episode-b.episode));
    return episodes;
}

// ============ FOLDER TRAVERSAL FOR STREAMS ============
async function getFolderLinks(pageUrl) {
    return cachedRequest(`folders:${pageUrl}`, CACHE_TTL, async () => {
        const html = await fetchHTML(pageUrl, 12000);
        const $ = cheerio.load(html);

        const links = [];
        // moviesda: .f a, a[href*="-movie/"], a[href*="-web-series/"]
        // isaidub: a[href*="/movie/"] (for original, season, quality folders)
        $('.f a, a[href*="-movie/"], a[href*="-web-series/"], a[href*="/movie/"][href*="-original"], a[href*="/movie/"][href*="-season"], a[href*="/movie/"][href*="-1080p"], a[href*="/movie/"][href*="-720p"], a[href*="/movie/"][href*="-360p"]').each((i, el) => {
            const $el = $(el);
            const href = $el.attr('href');
            const text = $el.text().trim();
            if (href && text && !text.toLowerCase().includes('a-z') && !text.toLowerCase().includes('category')) {
                links.push({ text, url: resolveUrl(href, pageUrl) });
            }
        });
        return links;
    });
}

async function getDownloadLinks(pageUrl) {
    return cachedRequest(`downloads:${pageUrl}`, CACHE_TTL, async () => {
        const html = await fetchHTML(pageUrl, 12000);
        const $ = cheerio.load(html);

        const links = [];
        $('.folder a.coral, .dlink a, a[href*="/download/"]').each((i, el) => {
            const $el = $(el);
            const href = $el.attr('href');
            const text = $el.text().trim();
            if (href && (href.includes('/download/') || href.includes('moviespage') || href.includes('dubpage'))) {
                links.push({ text: text || 'Download', url: resolveUrl(href, pageUrl) });
            }
        });
        return links;
    });
}

// Fast path: from a download page, extract the ID and go directly to onestream
// - moviesda: moviespage.xyz -> play.onestream.today/stream/page/{ID}
// - isaidub: dubpage.xyz -> dub.onestream.today/stream/video/{ID}
async function resolveOnestreamSource(downloadPageUrl) {
    try {
        const html = await fetchHTML(downloadPageUrl, 8000);
        const $ = cheerio.load(html);
        
        // Check for isaidub (dubpage.xyz) or moviesda (moviespage.xyz)
        const isIsaidub = downloadPageUrl.includes('isaidub') || html.includes('dubpage.xyz');
        
        let onestreamUrl;
        if (isIsaidub) {
            // isaidub: look for dubpage.xyz link
            const dubpageLink = $('a[href*="dubpage.xyz/download/view/"]').first().attr('href');
            if (!dubpageLink) return null;
            const idMatch = dubpageLink.match(/\/download\/view\/(\d+)/i);
            if (!idMatch) return null;
            const id = idMatch[1];
            onestreamUrl = `https://dub.onestream.today/stream/video/${id}`;
        } else {
            // moviesda: look for moviespage.xyz link
            const moviespageLink = $('a[href*="download.moviespage.xyz/download/file/"]').first().attr('href');
            if (!moviespageLink) return null;
            const idMatch = moviespageLink.match(/\/download\/file\/(\d+)/i);
            if (!idMatch) return null;
            const id = idMatch[1];
            onestreamUrl = `https://play.onestream.today/stream/page/${id}`;
        }
        
        const onestreamHtml = await fetchHTML(onestreamUrl, 8000);
        const $onestream = cheerio.load(onestreamHtml);
        const source = $onestream('video source[src]').first().attr('src');
        if (source) return resolveUrl(source, onestreamUrl);
    } catch {
        // fall back to normal chain
    }
    return null;
}

// Follow the site's link chain to an actual playable media URL:
// moviesda download page -> download.moviespage.xyz -> movies.downloadpage.xyz
// -> play.onestream.today -> <video><source src=...> -> direct MP4
const STREAM_CACHE_TTL = 1000 * 60 * 2;

// Follow redirects only until response headers arrive. Range GET avoids the
// CDN 403 that HEAD receives; destroying the stream avoids downloading the file.
function isPlayableMediaUrl(url, contentType = '') {
    try {
        const u = new URL(url);
        const host = (u.hostname || '').toLowerCase();
        const path = (u.pathname || '').toLowerCase();
        const ct = (contentType || '').toLowerCase();
        // Reject obvious error/doc pages
        if (host === 'www.fastly.com' || host === 'fastly.com') return false;
        if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) return false;
        if (ct.includes('video/') || ct.includes('audio/') || ct.includes('application/octet-stream') || ct.includes('binary/octet-stream') || ct.includes('application/vnd.apple.mpegurl')) return true;
        if (/\.(mp4|m3u8|mkv|webm|mov|avi|ts)(\?|$)/i.test(path + (u.search || ''))) return true;
        // Some CDNs omit content-type but serve real file URLs on known hosts
        if (/\b(southbytes|mvbytes|downloadpage|moviespage|onestream|streamcdn)\b/i.test(host) && /\/files?\//i.test(path)) return true;
        return false;
    } catch {
        return false;
    }
}

function probeMediaUrl(url) {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            resolve(result);
        };

        let request;
        try {
            request = got.stream(url, {
                followRedirect: true,
                timeout: { request: 8000 },
                retry: { limit: 0 },
                headers: { 'User-Agent': USER_AGENTS[0], Range: 'bytes=0-0' },
            });
        } catch {
            return finish({ url, ok: false, contentType: '', finalUrl: url });
        }

        request.on('response', (response) => {
            const finalUrl = response.url || url;
            const contentType = response.headers['content-type'] || '';
            const ok = response.statusCode >= 200 && response.statusCode < 400 && isPlayableMediaUrl(finalUrl, contentType);
            finish({ url: finalUrl, finalUrl, ok, contentType, statusCode: response.statusCode });
            request.destroy();
        });
        request.on('error', () => finish({ url, ok: false, contentType: '', finalUrl: url }));
        request.on('end', () => finish({ url, ok: false, contentType: '', finalUrl: url }));
    });
}

async function resolveStreamsFromDownloadPage(downloadPageUrl, textHint = '') {
    const url = await getStreamUrl(downloadPageUrl);
    if (!url) return [];
    const label = (textHint || 'Stream').replace(/isaiDub.?io?s*[-:]?s*/gi,'').replace(/Moviesda.?Mobi?s*/gi,'').trim() || 'Stream';
    // Final safety: never return obvious non-media pages
    if (!isPlayableMediaUrl(url, '')) {
        // allow if it looks like a direct file URL even if probe was skipped
        if (!/\.(mp4|m3u8|mkv|webm)(\?|$)/i.test(url) && !/(download|open)\.php\?.*(stream=1|dl=)/i.test(url)) return [];
    }
    return [{
        url,
        title: label,
        quality: parseQualityFromText(label) || parseQualityFromText(downloadPageUrl) || 'HD'
    }];
}

async function getStreamUrl(downloadPageUrl) {
    return cachedRequest(`stream:${downloadPageUrl}`, STREAM_CACHE_TTL, async () => {
        const resolveStartedAt = Date.now();

        const tryCandidate = async (candidate, sourceLabel = 'candidate') => {
            if (!candidate) return null;
            const probe = await probeMediaUrl(candidate);
            if (probe.ok && probe.url) {
                timing(`stream URL ${downloadPageUrl} (${sourceLabel})`, resolveStartedAt);
                return probe.url;
            }
            return null;
        };

        // Fast path: if the download page links to moviespage.xyz, extract ID
        // and go directly to onestream.today which has <video><source>
        const fastSource = await resolveOnestreamSource(downloadPageUrl);
        const fastResolved = await tryCandidate(fastSource, 'onestream');
        if (fastResolved) return fastResolved;

        // Fallback: original chain traversal
        let current = downloadPageUrl;
        let mediaUrl = null;
        const visited = new Set();
        const candidates = [];

        for (let hop = 0; hop < 8; hop++) {
            if (visited.has(current)) break;
            visited.add(current);

            if (/\.(mp4|m3u8|mkv|webm)(\?|$)/i.test(current) || /(download|open)\.php\?.*(stream=1|dl=)/i.test(current)) {
                candidates.push(current);
                break;
            }

            const html = await fetchHTML(current, 10000);
            const $ = cheerio.load(html);

            // Player page: <video><source src="..." type="video/mp4"></video>
            const sources = [];
            $('video source[src], source[src], video[src]').each((_, el) => {
                const src = $(el).attr('src');
                if (src) sources.push(resolveUrl(src, current));
            });
            for (const src of sources) candidates.push(src);
            if (sources.length) {
                for (const src of sources) {
                    const ok = await tryCandidate(src, 'player-source');
                    if (ok) return ok;
                }
            }

            // Prefer "Watch Online" / stream links over plain download links
            const selectors = [
                'a[href*="onestream.today/stream/page/"]',
                'a[href*="stream/page/"]',
                'a[href*="downloadpage.xyz/download/page/"]',
                'a[href*="moviespage.xyz/download/file/"]',
                'a[href*="southbytes.xyz/open.php"]',
                'a[href*="mvbytes.xyz/open.php"]',
                'a[href*="open.php?dl="]'
            ];
            let next = null;
            for (const selector of selectors) {
                const href = $(selector).first().attr('href');
                if (href) { next = resolveUrl(href, current); break; }
            }
            if (!next) break;
            current = next;
        }

        // Try collected candidates (from chain) before giving up
        for (const candidate of candidates) {
            const ok = await tryCandidate(candidate, 'chain');
            if (ok) return ok;
        }

        mediaUrl = mediaUrl || candidates[candidates.length - 1] || current;

        // Resolve redirects to the final CDN URL. This waits for headers only.
        const probe = await probeMediaUrl(mediaUrl);
        if (probe.ok && probe.url) {
            timing(`stream URL ${downloadPageUrl}`, resolveStartedAt);
            return probe.url;
        }

        // Last resort: if it still looks like a media URL, return it (better than nothing)
        if (/\.(mp4|m3u8|mkv|webm)(\?|$)/i.test(mediaUrl || '')) {
            timing(`stream URL ${downloadPageUrl} (unverified)`, resolveStartedAt);
            return mediaUrl;
        }

        timing(`stream URL ${downloadPageUrl} (unresolved)`, resolveStartedAt);
        return null;
    });
}

async function traverseFolders(pageUrl, depth = 0, maxDepth = 4) {
    if (depth > maxDepth) return [];

    return cachedRequest(`streams:${pageUrl}`, STREAM_CACHE_TTL, async () => {
        const traversalStartedAt = Date.now();
        if (pageUrl.includes('/download/')) {
            return [{ url: await getStreamUrl(pageUrl), title: 'Stream', quality: 'HD' }];
        }

        const downloadLinks = await getDownloadLinks(pageUrl);
        timing(`download links ${pageUrl}`, traversalStartedAt);
        if (downloadLinks.length > 0) {
            const groups = await mapLimit(downloadLinks.slice(0, 12), 6, async (dl) => {
                try {
                    const url = await getStreamUrl(dl.url);
                    if (!url) return null;
                    return {
                        url,
                        title: dl.text.replace(/Moviesda\.?Mobi?\s*/gi, '').trim() || 'Stream',
                        quality: parseQualityFromText(dl.text) || parseQualityFromText(pageUrl) || 'HD'
                    };
                } catch {
                    return null;
                }
            });
            return groups.filter(g => g && g.url);
        }

        // Highest-quality folders first: Stremio shows streams in the order returned.
        const folders = (await getFolderLinks(pageUrl))
            .sort((a, b) => qualityScore(parseQualityFromText(b.text) || parseQualityFromText(b.url))
                - qualityScore(parseQualityFromText(a.text) || parseQualityFromText(a.url)))
            .slice(0, 8);
        timing(`folders ${pageUrl}`, traversalStartedAt);
        const groups = await mapLimit(folders, 8, async (folder) => {
            try {
                const folderStreams = await traverseFolders(folder.url, depth + 1, maxDepth);
                return folderStreams.map(s => ({ ...s, title: `${folder.text} - ${s.title}` }));
            } catch {
                return [];
            }
        });
        return groups.flat();
    });
}

// ============ STREMIO ADDON ============
const builder = new addonBuilder({
    id: 'org.moviesda.nuvio.addon',
    name: 'Moviesda + IsaiDub (Nuvio)',
    version: '1.0.2',
    description: 'Tamil Moviesda and IsaiDub dubbed movies/series with direct streams. Nuvio/Stremio addon protocol.',
    logo: 'https://moviesda-stremio-addon.onrender.com/logo.png',
    catalogs: [
        { type: 'movie', id: 'moviesda-latest', name: 'Moviesda Latest Movies', extra: [{ name: 'skip' }] },
        { type: 'series', id: 'moviesda-latest-series', name: 'Moviesda Latest Series', extra: [{ name: 'skip' }] },
        { type: 'movie', id: 'moviesda-search', name: 'Moviesda Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
        { type: 'series', id: 'moviesda-series-search', name: 'Moviesda Series Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
        { type: 'movie', id: 'dubbed-latest', name: 'IsaiDub Movies', extra: [{ name: 'skip' }] },
        { type: 'series', id: 'dubbed-latest-series', name: 'IsaiDub Series', extra: [{ name: 'skip' }] },
        { type: 'movie', id: 'dubbed-search', name: 'IsaiDub Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
        { type: 'series', id: 'dubbed-series-search', name: 'IsaiDub Series Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] }
    ],
    resources: [
        { name: 'catalog', types: ['movie', 'series'], idPrefixes: [] },
        { name: 'meta', types: ['movie', 'series'], idPrefixes: ['moviesda:', 'isaidub:'] },
        { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'moviesda:', 'isaidub:'] }
    ],
    types: ['movie', 'series'],
    idPrefixes: ['moviesda:', 'isaidub:'],
    behaviorHints: { configurable: false, configurationRequired: false }
});

builder.defineCatalogHandler(async (args) => {
    const { type, id, extra } = args;
    const query = extra && extra.search;
    const skip = parseInt(extra && extra.skip, 10) || 0;
    console.log('CATALOG args:', JSON.stringify({ type, id, extra }));

    try {
        const config = await getGlobalConfig();
        const domain = config.domain;
        const indexData = await getMovieIndex(domain, config.latestUrl);
        const allMovies = indexData.movies || indexData; // backward compat
        const latestMovies = indexData.latestMovies || [];
        const dubbedMovies = indexData.dubbedMovies || [];

        let results;
        if (query && query.length >= 2) {
            // Check which search catalog is being used
            if (id === 'dubbed-search' || id === 'dubbed-series-search') {
                // Only search dubbed content
                const q = query.toLowerCase();
                results = dubbedMovies.filter(m => {
                    return m.name.toLowerCase().includes(q) || m.slug.includes(q.replace(/\s+/g, '-'));
                });
            } else {
                // Search in both moviesda and dubbed indexes (default behavior)
                const moviesdaResults = await searchIndex(query, domain, config.latestUrl);
                const dubbedResults = dubbedMovies.filter(m => {
                    const q = query.toLowerCase();
                    return m.name.toLowerCase().includes(q) || m.slug.includes(q.replace(/\s+/g, '-'));
                });
                results = [...moviesdaResults, ...dubbedResults];
            }
        } else if (id === 'moviesda-latest') {
            // Latest movies from yearly archive page (same order as site)
            results = [...latestMovies].filter(m => m.type === 'movie');
        } else if (id === 'moviesda-latest-series') {
            results = [...latestMovies].filter(m => m.type === 'series');
        } else if (id === 'dubbed-latest') {
            // Dubbed movies
            results = [...dubbedMovies].filter(m => m.type === 'movie');
        } else if (id === 'dubbed-latest-series') {
            results = [...dubbedMovies].filter(m => m.type === 'series');
        } else {
            // Fallback: all movies reversed (newest additions last in combined index)
            results = [...allMovies].reverse();
        }

        let filtered = results.filter(r => !type || r.type === type);
        if (skip > 0) filtered = filtered.slice(skip);
        return {
            metas: filtered
                .slice(0, 100)
                .map(r => ({
                    id: r.id,
                    type: r.type,
                    name: r.name,
                    poster: r.poster ? (r.poster.startsWith('http') ? r.poster : `https://${domain}${r.poster}`) : '',
                    releaseInfo: r.releaseInfo,
                }))
        };
    } catch (err) {
        console.error('Catalog error:', err.message);
        return { metas: [] };
    }
});

builder.defineMetaHandler(async (args) => {
    const { type, id } = args;
    const domain = await getGlobalDomain();
    let movieUrl;
    if (id.startsWith('isaidub:')) {
        movieUrl = id.replace('isaidub:', '');
    } else {
        movieUrl = rewriteMovieUrl(id.replace('moviesda:', ''), domain);
    }

    try {
        const html = await fetchHTML(movieUrl);
        const $ = cheerio.load(html);

        let title = $('h1').first().text().trim();
        if (!title || /^download/i.test(title)) {
            $('.line').each((i, el) => {
                const text = $(el).text().trim();
                if (/\((?:19|20)\d{2}\)|season/i.test(text)) {
                    title = text;
                    return false;
                }
            });
        }
        if (!title) {
            title = $('title').text().replace(/\s*Download\s+/i,'').replace(/\s+isaiDub.*$/i,'').trim();
        }
        title = title || 'Unknown Movie';
        const poster = $('img[src*="poster"]').first().attr('src')
            || $('img[src*="uploads/shots"]').first().attr('src')
            || $('img[src*="/uploads/"]').first().attr('src')
            || '';
        const description = $('.movie-synopsis').text().trim() || $('.pageDescr').text().trim() || '';
        const yearMatch = title.match(/\((\d{4})\)/);
        const year = yearMatch ? yearMatch[1] : '';

        const genres = [];
        $('.movie-info li').each((i, el) => {
            const text = $(el).text().trim();
            if (text.toLowerCase().startsWith('genres:')) {
                text.replace('Genres:', '').split(',').forEach(g => genres.push(g.trim()));
            }
        });

        const cleanTitle = title.replace(/\(\d{4}\)/, '').replace(/\s*(Tamil|Web Series|Movie|Full Movie Download).*$/i, '').trim();

        const posterUrl = poster
            ? (poster.startsWith('http') ? poster : resolveUrl(poster, movieUrl))
            : '';
        const meta = {
            id, type,
            name: cleanTitle || 'Unknown',
            ...(posterUrl ? { poster: posterUrl, background: posterUrl } : {}),
            description,
            releaseInfo: year,
            genres,
        };
        if (type === 'series') {
            const videos = await collectSeriesEpisodes(movieUrl, id).catch(() => []);
            if (videos.length) meta.videos = videos;
        }
        return { meta };
    } catch (err) {
        return { meta: { id, type, name: id.split('/').filter(Boolean).pop() || 'Movie' } };
    }
});

builder.defineStreamHandler(async (args) => {
    const startedAt = Date.now();
    const { type, id } = args;
    const config = await getGlobalConfig();
    const domain = config.domain;
    timing('domain', startedAt);

    try {
        let movieUrl;
        let episodeMeta = parseEpisodeVideoId(id);
        if (episodeMeta) {
            movieUrl = episodeMeta.pageUrl;
        } else if (id.startsWith('tt')) {
            // Cinemeta search result: map its IMDb ID to the matching Moviesda page.
            movieUrl = await findMoviesdaUrl(type, id, domain, config.latestUrl);
            if (!movieUrl) return { streams: [] };
            timing('imdb mapping', startedAt);
        } else if (id.startsWith('moviesda:')) {
            movieUrl = rewriteMovieUrl(id.replace('moviesda:', ''), domain);
        } else if (id.startsWith('isaidub:')) {
            // Dubbed content from isaidub.green - no rewriting needed
            movieUrl = id.replace('isaidub:', '');
        } else {
            return { streams: [] };
        }

        // For series base IDs (no specific episode selected), don't guess; meta provides episodes.
        if (type === 'series' && !episodeMeta && /-web-series\/?$/.test(movieUrl)) {
            return { streams: [] };
        }

        const streams = episodeMeta ? await resolveStreamsFromDownloadPage(movieUrl, episodeMeta.title || '') : await traverseFolders(movieUrl);
        timing('folder traversal', startedAt);
        const unique = [];
        const seen = new Set();
        for (const s of streams) {
            if (!seen.has(s.url)) {
                seen.add(s.url);
                unique.push({
                    title: s.title,
                    url: s.url,
                    quality: mapQuality(s.quality),
                    behaviorHints: { bingeGroup: `moviesda-${id}` }
                });
            }
        }
        unique.sort((a, b) => qualityScore(b.quality) - qualityScore(a.quality));
        return { streams: unique };
    } catch (err) {
        console.error('Stream error:', err.message);
        return { streams: [] };
    }
});

module.exports = { getMovieIndex, searchIndex, traverseFolders, rewriteMovieUrl, findMoviesdaUrl };

// ============ WEB SERVER / INSTALL PAGE ============
function landingPage(host, manifestUrl, domain) {
    const installUrl = `nuvio://${host}/manifest.json`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Moviesda + IsaiDub for Nuvio</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         font-family: 'Segoe UI', Arial, sans-serif; color:#eef0f4;
         background: radial-gradient(circle at 20% 20%, #24304d, #0e1117 60%); }
  .card { width:min(560px,92vw); padding:36px; border-radius:18px; text-align:center;
          background:#181c25; box-shadow:0 20px 60px #0008; border:1px solid #ffffff14; }
  h1 { margin:0 0 6px; font-size:30px; }
  .sub { margin:0 0 24px; color:#9aa4b8; font-size:14px; }
  .domain { background:#0d1016; border:1px solid #ffffff18; border-radius:10px;
            padding:12px 16px; margin:18px 0 26px; font-size:14px; }
  .domain b { color:#7ee2b8; font-family:Consolas,monospace; }
  a.btn { display:block; width:100%; padding:15px; margin:10px 0; border-radius:10px;
          text-decoration:none; font-weight:700; font-size:16px; }
  .primary { background:#8a5aab; color:#fff; }
  .manifest { margin-top:22px; font-size:12px; color:#788298; word-break:break-all; }
  .manifest code { color:#a9b6cf; }
</style>
</head>
<body>
<div class="card">
  <h1>Moviesda + IsaiDub for Nuvio</h1>
  <p class="sub">Tamil movies &amp; dubbed series · highest quality first</p>
  <div class="domain">Shared site domain: <b>${domain}</b></div>
  <a class="btn primary" href="${installUrl}">Install in Nuvio</a>
  <p class="sub" style="margin-top:14px">Local Nuvio build. One shared install link; the domain is updated globally by the addon owner.</p>
  <p class="manifest">Direct addon URL:<br><code>${manifestUrl}</code></p>
</div>
</body>
</html>`;
}

if (require.main === module) {
    const addonInterface = builder.getInterface();
    const app = express();
    app.set('trust proxy', true);

    // Nuvio expects CORS and Cache-Control on every response.
    app.use((req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Cache-Control', 'public, max-age=300');
        if (req.method === 'OPTIONS') return res.sendStatus(204);
        next();
    });

    app.use(getRouter(addonInterface));

    app.get('/', async (req, res) => {
        try {
            const domain = await getGlobalDomain();
            const manifestUrl = `${req.protocol}://${req.get('host')}/manifest.json`;
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end(landingPage(req.get('host'), manifestUrl, domain));
        } catch (err) {
            res.status(500).send(err.message);
        }
    });

    // Old custom-domain links now lead everyone back to the one shared page.
    app.get('/configure', (req, res) => res.redirect('/'));

    app.get('/health', async (req, res) => {
        res.json({ ok: true, domain: await getGlobalDomain(), configUrl: CONFIG_URL });
    });

    scheduleAutoRefresh();
    // Warm catalog cache in background so first live users get fresh data.
    refreshCatalogCaches('startup').catch(() => {});
    const port = process.env.PORT || 7101;
    app.listen(port, () => {
        console.log(`Moviesda Nuvio Addon v1 listening on port ${port}`);
        console.log(`Install page:  http://localhost:${port}/`);
        console.log(`Manifest:      http://localhost:${port}/manifest.json`);
        console.log(`Global config: ${CONFIG_URL}`);
    });
}

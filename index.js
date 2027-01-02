const { addonBuilder } = require('stremio-addon-sdk');
const gotMod = require('got');
const got = gotMod.default || gotMod;
const cheerio = require('cheerio');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const getRouter = require('stremio-addon-sdk/src/getRouter');
const http = require('http');
const https = require('https');
const { getGlobalDomain, getGlobalConfig, CONFIG_URL, DEFAULT_DUBBED_DOMAIN } = require('./globalConfig');

// Shared HTTP agents for connection pooling
const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10, timeout: 60000, keepAliveMsecs: 30000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10, timeout: 60000, keepAliveMsecs: 30000 });

// Pre-warm cache for recently successful onestream IDs
const onestreamIdCache = new Map(); // id -> { url, expiresAt }
const ONESTREAM_ID_CACHE_TTL = 4 * 60 * 1000; // 4 minutes (shorter than CDN token TTL)

// ============ CONFIGURATION ============
const DEFAULT_DOMAIN = 'moviesda37.com';
const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';

// ============ CDN/STREAM CONFIGURATION ============
// CDN signed URLs expire ~5 minutes after minting
const CDN_TOKEN_TTL_MS = 5 * 60 * 1000; // 5 minutes
const STREAM_CACHE_TTL = 1000 * 30; // 30s cache for stream resolution

// Known CDN hosts that serve signed URLs (expire quickly)
const CDN_HOSTS = [
    'southbytes.xyz', 'mvbytes.xyz', 'cinebytes.xyz', 
    'kollybytes.top', 'southbytes.com', 'onestream.today',
    'kollyview.xyz', 'moviespage.xyz', 'downloadpage.xyz',
    'play.onestream.today', 'dub.onestream.today',
    'fastly.mvbytes.xyz', 'fastly.cinebytes.xyz', 
    'fastly.southbytes.xyz', 'fastly.cinebytes.xyz',
    'zero1.kollybytes.top', 'kollybytes.top'
];

// Fallback domain chain for automatic failover
const DOMAIN_FALLBACK_CHAIN = [
    'moviesda38.com',
    'moviesda39.com',
    'moviesda37.com'
];

// ============ METRICS/LOGGING ============
const metrics = {
    streamRequests: 0,
    streamSuccess: 0,
    streamFailures: 0,
    cdnFailures: 0,
    domainFailovers: 0,
    onestreamSuccess: 0,
    fallbackSuccess: 0,
    lastFailure: null,
    lastSuccess: null,
    bySource: {}
};

function recordStreamMetric(source = 'unknown', success = true) {
    metrics.streamRequests++;
    if (success) {
        metrics.streamSuccess++;
        metrics.lastSuccess = Date.now();
    } else {
        metrics.streamFailures++;
        metrics.lastFailure = Date.now();
    }
    if (!metrics.bySource[source]) {
        metrics.bySource[source] = { success: 0, failure: 0 };
    }
    metrics.bySource[source][success ? 'success' : 'failure']++;
}

function recordCdnFailure() {
    metrics.cdnFailures++;
}

function recordDomainFailover() {
    metrics.domainFailovers++;
}

function recordOnestreamSuccess() {
    metrics.onestreamSuccess++;
}

function recordFallbackSuccess() {
    metrics.fallbackSuccess++;
}

function getMetrics() {
    return {
        ...metrics,
        successRate: metrics.streamRequests > 0 
            ? (metrics.streamSuccess / metrics.streamRequests * 100).toFixed(2) + '%'
            : '0%',
        uptime: process.uptime()
    };
}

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

// Public IDs omit the trailing slash so Stremio/Nuvio requests never end in
// `%2F.json` (rejected by some edge proxies). Upstream sites require the slash,
// so restore it whenever an ID is resolved into a page URL.
function withPageSlash(url) {
    return /^https?:\/\//i.test(url) && !/[?#]/.test(url) && !url.endsWith('/') ? `${url}/` : url;
}

// Movie IDs saved in Stremio contain the domain that was current when they were
// added. When the owner changes the global domain, rewrite those old IDs so
// existing users keep working without reinstalling.
function rewriteMovieUrl(rawUrl, targetDomain) {
    try {
        const url = new URL(rawUrl);
        if (/moviesda/i.test(url.hostname) && url.hostname !== targetDomain) {
            url.hostname = targetDomain;
            return withPageSlash(url.href);
        }
    } catch { /* not a full URL - leave it alone */ }
    return withPageSlash(rawUrl);
}

// Same for IsaiDub IDs: when the owner changes dubbedDomain in config.json,
// saved isaidub: links from the old domain are transparently rewritten.
function rewriteDubbedUrl(rawUrl, targetDomain) {
    try {
        const url = new URL(rawUrl);
        if (/isai?dub/i.test(url.hostname) && url.hostname !== targetDomain) {
            url.hostname = targetDomain;
            return withPageSlash(url.href);
        }
    } catch { /* not a full URL - leave it alone */ }
    return withPageSlash(rawUrl);
}

// ============ MEDIA LINK ROTATION (fixes ~5 min upstream token expiry) ============
// Upstream CDN links expire ~5 minutes after minting, which cuts off long
// movies mid-play. The addon hands players a stable /media/... URL that 302s
// to a freshly minted, verified CDN URL on EVERY player request (play, seek,
// retry) - costing only a few hundred bytes of Render bandwidth instead of
// relaying gigabytes of video. Set MEDIA_PROXY_RELAY=1 (paid/Pro plan) to use
// /relay/... which pipes bytes and resumes with a fresh token on disconnect.
const PROXY_SECRET = process.env.MEDIA_PROXY_SECRET || 'moviesda-shared-media-proxy-v1';
const USE_BYTE_RELAY = process.env.MEDIA_PROXY_RELAY === '1';

function getPublicBaseUrl() {
    return (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_BASE_URL
        || `http://localhost:${process.env.PORT || 7000}`).replace(/\/+$/, '');
}

function encodeMediaKey(target) {
    const payload = Buffer.from(target, 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', PROXY_SECRET).update(payload).digest('base64url').slice(0, 16);
    return `${payload}.${sig}`;
}

function decodeMediaKey(key) {
    try {
        const [payload, sig] = String(key || '').split('.');
        if (!payload || !sig) return null;
        const expected = crypto.createHmac('sha256', PROXY_SECRET).update(payload).digest('base64url').slice(0, 16);
        if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
        const target = Buffer.from(payload, 'base64url').toString('utf8');
        // Only allow stable player/gate URLs we generate ourselves.
        if (!/^https:\/\/(play|dub)\.onestream\.today\/stream\/(page|video)\/\d+\/?$/i.test(target)
            && !/^https:\/\/[a-z0-9.-]*(moviesda|isai?dub)[a-z0-9.-]*\//i.test(target)) return null;
        return target;
    } catch { return null; }
}

function makeProxyUrl(target, sourceIndex = 0) {
    const route = USE_BYTE_RELAY ? 'relay' : 'media';
    return `${getPublicBaseUrl()}/${route}/${encodeMediaKey(target)}/${sourceIndex}`;
}

// Find one freshly signed, actually playable CDN URL and 302 the player to it.
async function redirectToFreshSource(target, idx, res) {
    for (let attempt = 0; attempt < 3; attempt++) {
        const sources = await getProxySources(target, attempt >= 1);
        if (!sources.length) break;
        for (const src of rotateSources(sources, idx)) {
            const probe = await probeMediaUrl(src);
            if (probe.ok && probe.url) {
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('Access-Control-Allow-Origin', '*');
                return res.redirect(302, probe.url);
            }
        }
    }
    return res.status(502).end('no playable upstream source');
}

async function getProxySources(target, force = false) {
    if (/^https:\/\/(play|dub)\.onestream\.today\/stream\//i.test(target)) {
        return fetchFreshOnestreamSources(target);
    }
    const onestreamUrl = await resolveOnestreamPageUrl(target, force);
    return onestreamUrl ? fetchFreshOnestreamSources(onestreamUrl) : [];
}

function isBadUpstreamResponse(r) {
    const ct = String(r.headers['content-type'] || '').toLowerCase();
    const finalHost = r.url ? (() => { try { return new URL(r.url).hostname.toLowerCase(); } catch { return ''; } })() : '';
    return (r.statusCode !== 200 && r.statusCode !== 206)
        || ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')
        || finalHost === 'www.fastly.com' || finalHost === 'fastly.com';
}

function rotateSources(sources, idx) {
    if (!sources.length) return sources;
    const rot = idx % sources.length;
    return [...sources.slice(rot), ...sources.slice(0, rot)];
}

// Streams the requested byte range from freshly minted upstream URLs. If the
// CDN drops the connection or its ~5 min token expires mid-transfer, we re-mint
// a new signed URL and resume from the exact byte offset already sent, so the
// player sees one uninterrupted response.
function pipeUpstreamMedia(target, req, res, isHead, idx = 0) {
    return new Promise((resolve) => {
        const rangeHeader = String(req.headers.range || '').trim();
        const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        const suffix = /^bytes=-(\d+)$/.exec(rangeHeader);
        let start = m ? Number(m[1]) : (suffix ? null : 0);
        let fixedEnd = m && m[2] ? Number(m[2]) : null;
        const isRange = Boolean(rangeHeader);
        let total = null;
        let sent = 0;
        let skipped = 0;
        let headersSent = false;
        let finished = false;
        let attempts = 0;
        let currentUpstream = null;
        const MAX_ATTEMPTS = 12;

        const finish = (ok) => { if (!finished) { finished = true; resolve(ok); } };
        const expectedBytes = () => {
            if (start === null) return Infinity;
            if (fixedEnd !== null) return fixedEnd - start + 1;
            return total !== null ? total - start : Infinity;
        };
        const sendHeaders = (r) => {
            const cr = r.headers['content-range'];
            if (cr) {
                const cm = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(cr).trim());
                if (cm) {
                    if (start === null) start = Number(cm[1]);
                    if (suffix && fixedEnd === null && sent === 0) fixedEnd = Number(cm[2]);
                    if (total === null && cm[3] !== '*') total = Number(cm[3]);
                }
            }
            if (!total && r.statusCode === 200 && r.headers['content-length']) {
                total = Number(r.headers['content-length']);
            }
            res.status(isRange ? 206 : 200);
            res.setHeader('Content-Type', r.headers['content-type'] || 'video/mp4');
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Accept-Ranges', 'bytes');
            if (isRange) {
                const clientEnd = fixedEnd !== null
                    ? (total !== null ? Math.min(fixedEnd, total - 1) : fixedEnd)
                    : (total !== null ? total - 1 : null);
                if (clientEnd !== null) {
                    res.setHeader('Content-Range', `bytes ${start}-${clientEnd}/${total !== null ? total : '*'}`);
                    res.setHeader('Content-Length', clientEnd - start + 1);
                } else if (r.statusCode === 206 && r.headers['content-length']) {
                    res.setHeader('Content-Length', r.headers['content-length']);
                }
            } else if (total !== null) {
                res.setHeader('Content-Length', total);
            }
            headersSent = true;
        };

        res.on('close', () => { if (!res.writableEnded) finish(false); });
        res.on('drain', () => { if (currentUpstream) currentUpstream.resume(); });

        const openOne = (src) => new Promise((out) => {
            let settled = false;
            let ended = false;
            const done = (v) => { if (!settled) { settled = true; if (currentUpstream === upstream) currentUpstream = null; out(v); } };
            const headers = { 'User-Agent': USER_AGENTS[0] };
            if (!isHead) {
                headers.Range = (start === null && suffix)
                    ? rangeHeader
                    : `bytes=${start + sent}-${fixedEnd !== null ? fixedEnd : ''}`;
            }
            const upstream = got.stream(src, {
                method: isHead ? 'HEAD' : 'GET',
                headers,
                followRedirect: true,
                retry: { limit: 0 },
                throwHttpErrors: false,
                decompress: false,
                timeout: { response: 25000 },
            });
            currentUpstream = upstream;
            upstream.on('error', () => done(finished ? 'closed' : 'ok'));
            if (isHead) {
                upstream.on('response', (r) => {
                    if (isBadUpstreamResponse(r)) { upstream.destroy(); return done('bad'); }
                    sendHeaders(r);
                    res.end();
                    upstream.destroy();
                    done('complete');
                });
                return;
            }
            upstream.on('response', (r) => {
                if (finished) { upstream.destroy(); return done('closed'); }
                if (isBadUpstreamResponse(r)) { upstream.destroy(); return done('bad'); }
                if (!headersSent) sendHeaders(r);
                // Some CDNs ignore Range and send from byte 0: align to start.
                const ignoreRange = r.statusCode === 200 && start > 0 && skipped < start;
                upstream.on('data', (chunk) => {
                    if (ended || finished) { upstream.destroy(); return; }
                    let buf = chunk;
                    if (ignoreRange && skipped < start) {
                        const need = start - skipped;
                        if (buf.length <= need) { skipped += buf.length; return; }
                        buf = buf.slice(need);
                        skipped = start;
                    }
                    const remaining = expectedBytes() - sent;
                    if (buf.length > remaining) buf = buf.slice(0, Math.max(0, remaining));
                    if (buf.length) {
                        sent += buf.length;
                        if (!res.write(buf)) upstream.pause();
                    }
                    if (sent >= expectedBytes()) {
                        ended = true;
                        upstream.destroy();
                        res.end();
                        done('complete');
                    }
                });
                upstream.on('end', () => {
                    if (ended || finished) return done(ended ? 'complete' : 'closed');
                    if (sent >= expectedBytes() || (total === null && fixedEnd === null)) {
                        ended = true;
                        res.end();
                        done('complete');
                    } else {
                        done('ok'); // truncated by CDN -> resume with fresh token
                    }
                });
            });
        });

        const run = async () => {
            while (!finished && attempts < MAX_ATTEMPTS) {
                attempts++;
                const sources = await getProxySources(target, attempts >= 3);
                if (!sources.length) break;
                for (const src of rotateSources(sources, idx)) {
                    if (finished) break;
                    const outcome = await openOne(src);
                    if (outcome === 'complete') { finish(true); return; }
                    if (outcome === 'closed') { finish(false); return; }
                    if (outcome === 'ok') break; // re-mint and continue from `sent`
                }
            }
            if (!finished) {
                if (!res.headersSent) res.status(502).end('upstream unavailable');
                else res.destroy();
                finish(false);
            }
        };
        run().catch(() => {
            if (!res.headersSent) res.status(502).end('upstream error');
            else res.destroy();
            finish(false);
        });
    });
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
        agent: { http: httpAgent, https: httpsAgent },
    });
    return response.body;
}

// ============ MOVIE INDEX (from sitemap + A-Z listings + latest) ============
function addMovieToList(movies, url, domain, poster = '') {
    // Accept both old (moviesda38.com) and new (moviesda39.com) domains during transition
    const validDomains = [domain, domain.replace('39', '38'), domain.replace('38', '39')];
    if (!validDomains.some(d => url.includes(d))) return false;
    
    const slug = url.replace(`https://${domain}/`, '').replace(/\/$/, '');
    // Only movie/web-series pages
    if (!slug.includes('-tamil-movie') && !slug.includes('-web-series') && !slug.includes('-tamil-web-series')) return false;
    if (slug.includes('latest-updates') || slug.includes('tamil-movies/')) return false;
    
    const { title, year } = parseSlug(slug);
    if (!title || title.length < 2) return false;
    
    // Avoid duplicates
    if (movies.some(m => m.slug === slug.toLowerCase())) return false;
    
    movies.push({
        // No trailing slash in IDs: Stremio/Nuvio request `<encoded id>.json`,
        // and a `%2F` immediately before `.json` is rejected by some edge proxies.
        id: `moviesda:${url.replace(/\/$/, '')}`,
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
    // Fetch from the configured IsaiDub domain - Tamil All Dubbed Movies page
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
                        // Strip "movie/" prefix from IsaiDub item URLs
                        const cleanSlug = slug.replace(/^movie\//, '');
                        const { title, year } = parseSlug(cleanSlug);
                        if (title && title.length >= 2) {
                            // Avoid duplicates
                            if (!movies.some(m => m.slug === slug.toLowerCase())) {
                                movies.push({
                                    id: `isaidub:${fullUrl.replace(/\/$/, '')}`,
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

function getIndexPath(domain, dubbedDomain = DEFAULT_DUBBED_DOMAIN) {
    return path.join(__dirname, `index-${domain.replace(/[^a-z0-9.-]/gi, '_')}-${dubbedDomain.replace(/[^a-z0-9.-]/gi, '_')}-${INDEX_CACHE_VERSION}.json`);
}

async function refreshCatalogCaches(reason = 'scheduled') {
    const startedAt = Date.now();
    try {
        const config = await getGlobalConfig().catch(() => ({ domain: DEFAULT_DOMAIN, dubbedDomain: DEFAULT_DUBBED_DOMAIN, latestUrl: '/moviesda-tamil-movies-2026/' }));
        const domain = config.domain || DEFAULT_DOMAIN;
        const dubbedDomain = config.dubbedDomain || DEFAULT_DUBBED_DOMAIN;
        const latestUrl = config.latestUrl || '/moviesda-tamil-movies-2026/';
        // Remove persisted index files (current + legacy) so next getMovieIndex rebuilds from site
        try { fs.rmSync(getIndexPath(domain, dubbedDomain), { force: true }); } catch {}
        try { fs.rmSync(getIndexPath(domain), { force: true }); } catch {}
        for (const key of Array.from(cache.keys())) {
            if (key.startsWith('index:') || key.startsWith('latest:') || key.startsWith('search:') || key.startsWith('dubbed-search:') || key.startsWith('dubbed:latest:')) {
                cache.delete(key);
            }
        }
        await getMovieIndex(domain, latestUrl, dubbedDomain);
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

async function getMovieIndex(domain, latestUrl = '/moviesda-tamil-movies-2026/', dubbedDomain = DEFAULT_DUBBED_DOMAIN) {
    const cacheKey = `index:${domain}:${dubbedDomain}:${INDEX_CACHE_VERSION}`;
    const cached = cache.get(cacheKey);
    if (cached && Date.now() - cached.time < INDEX_TTL) {
        return cached.data;
    }

    // Persisted index: survives restarts and avoids rebuilding on every launch
    try {
        const saved = JSON.parse(fs.readFileSync(getIndexPath(domain, dubbedDomain), 'utf8'));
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
            // New format; a cached index without dubbedMovies predates IsaiDub support
            // and would hide newly added dubbed releases (e.g. Avengers: Doomsday).
            if (!Array.isArray(savedMovies.dubbedMovies) || savedMovies.dubbedMovies.length === 0) {
                console.log('Cached index lacks dubbedMovies; rebuilding');
            } else {
                cache.set(cacheKey, { data: savedMovies, time: saved.time });
                console.log(`Loaded ${savedMovies.movies.length} movies from cached index`);
                return savedMovies;
            }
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
    
    // Source 4: Dubbed movies from the configured IsaiDub domain
    const dubbedMovies = [];
    await buildDubbedIndex(dubbedMovies, dubbedDomain);
    console.log(`  + dubbed: ${dubbedMovies.length} movies from ${dubbedDomain}`);
    
    const result = { movies, latestMovies, dubbedMovies };
    cache.set(cacheKey, { data: result, time: Date.now() });
    try {
        fs.writeFileSync(getIndexPath(domain, dubbedDomain), JSON.stringify({ time: Date.now(), movies: result }));
    } catch (err) {
        console.error(`  index cache write failed: ${err.message}`);
    }
    return result;
}

// Search the local index
async function searchIndex(query, domain, latestUrl = '/moviesda-tamil-movies-2026/', dubbedDomain = DEFAULT_DUBBED_DOMAIN) {
    const indexData = await getMovieIndex(domain, latestUrl, dubbedDomain);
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

async function findMoviesdaUrl(type, rawImdbId, domain, latestUrl = '/moviesda-tamil-movies-2026/', dubbedDomain = DEFAULT_DUBBED_DOMAIN) {
    const imdbId = String(rawImdbId || '').match(/tt\d+/)?.[0];
    if (!imdbId) return null;

    return cachedRequest(`imdb:${type}:${imdbId}:${domain}:${dubbedDomain}`, CACHE_TTL, async () => {
        const meta = await getCinemetaMeta(type, imdbId);
        if (!meta) return null;

        const indexData = await getMovieIndex(domain, latestUrl, dubbedDomain);
        const movies = [...(indexData.movies || indexData), ...(indexData.dubbedMovies || [])]; // include IsaiDub dubbed pages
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
        });
    }

    const rootLinks = await getFolderLinks(seriesUrl);
    const rootDownloads = await getDownloadLinks(seriesUrl).catch(() => []);
    for (const dl of rootDownloads) await addEpisodeFromDownloadPage(dl.url, dl.text);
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
        // .folder a covers isaiDub's generic quality/release folder pages
        // (e.g. "-hd-line-audio", "-movie-hq-predvd") that the suffix rules miss.
        // Updated for moviesda39.com patterns: -original-movie/, -1080p-hd-movie/, -720p-hd-movie/, -360p-hd-movie/, -hd-movie/
        $('.f a, .folder a[href*="/movie/"], a[href*="-movie/"], a[href*="-original-movie/"], a[href*="-hd-movie/"], a[href*="-web-series/"], a[href*="/movie/"][href*="-original"], a[href*="/movie/"][href*="-season"], a[href*="/movie/"][href*="-1080p"], a[href*="/movie/"][href*="-720p"], a[href*="/movie/"][href*="-360p"]').each((i, el) => {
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

// Fast path: from a download page, find the stable onestream player URL.
// - moviesda: view.kollyview.xyz/open/file/{ID} or moviespage.xyz -> play.onestream.today/stream/page/{ID}
// - isaidub: dubpage.xyz -> dub.onestream.today/stream/video/{ID}
// The player page generates fresh short-lived signed CDN links (~5 min), so we
// cache only this stable player URL and re-read the page on every stream request.
async function resolveOnestreamPageUrl(downloadPageUrl, force = false) {
    const resolve = async () => {
        try {
            const html = await fetchHTML(downloadPageUrl, 8000);
            const $ = cheerio.load(html);

            const isIsaidub = /isai?dub/i.test(downloadPageUrl) || html.includes('dubpage.xyz');
            if (isIsaidub) {
                const dubpageLink = $('a[href*="dubpage.xyz/download/view/"]').first().attr('href');
                const idMatch = dubpageLink && dubpageLink.match(/\/download\/view\/(\d+)/i);
                if (idMatch) return `https://dub.onestream.today/stream/video/${idMatch[1]}`;
            } else {
                // Direct link when already present, otherwise the current
                // kollyview.xyz gate or the older moviespage/downloadpage/kollydown gates.
                const direct = $('a[href*="onestream.today/stream/page/"]').first().attr('href');
                let idMatch = direct && direct.match(/\/stream\/page\/(\d+)/i);
                if (!idMatch) {
                    const gateLink = $('a[href*="view.kollyview.xyz/open/file/"], a[href*="download.moviespage.xyz/download/file/"], a[href*="downloadpage.xyz/download/page/"], a[href*="download.kollydown.xyz/download/page/"]').first().attr('href');
                    idMatch = gateLink && gateLink.match(/\/(?:file|page)\/(\d+)/i);
                }
                if (idMatch) return `https://play.onestream.today/stream/page/${idMatch[1]}`;
            }
        } catch {
            // fall back to normal chain
        }
        return null;
    };
    return force ? resolve() : cachedRequest(`onestream:${downloadPageUrl}`, CACHE_TTL, resolve);
}

async function fetchFreshOnestreamSources(onestreamUrl) {
    try {
        // Bypass fetchHTML cache: we need a newly signed media URL every time.
        const res = await got(onestreamUrl, {
            headers: { 'User-Agent': USER_AGENTS[0], 'Cache-Control': 'no-cache' },
            timeout: { request: 15000 },
            retry: { limit: 1 },
            cache: false,
            agent: { http: httpAgent, https: httpsAgent },
        });
        const $ = cheerio.load(res.body);
        const sources = [];
        $('video source[src], source[src], video[src]').each((_, el) => {
            const src = $(el).attr('src');
            if (src) sources.push(resolveUrl(src, onestreamUrl));
        });
        return sources;
    } catch {
        return [];
    }
}

// Follow the site's link chain to an actual playable media URL:
// moviesda download page -> download.moviespage.xyz -> movies.downloadpage.xyz
// -> play.onestream.today -> <video><source src=...> -> direct MP4
// Keep cached stream URLs well inside the CDN's ~5 minute signed-token lifetime.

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

function hasMediaSignature(body) {
    if (!body || body.length < 8) return false;
    // MP4 / MOV: "ftyp" box at offset 4
    if (body.slice(4, 8).toString('ascii') === 'ftyp') return true;
    // Matroska / WebM
    if (body[0] === 0x1a && body[1] === 0x45 && body[2] === 0xdf && body[3] === 0xa3) return true;
    // HLS playlist
    if (body.slice(0, 7).toString('ascii') === '#EXTM3U') return true;
    // AVI
    if (body.slice(0, 4).toString('ascii') === 'RIFF' && body.slice(8, 12).toString('ascii') === 'AVI ') return true;
    return false;
}

async function probeMediaUrl(url) {
    let last = { url, ok: false, contentType: '', finalUrl: url, definitiveBad: false };
    // CDN edge nodes occasionally return a transient HTML error page; retry once
    // before concluding a link is bad.
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await got(url, {
                method: 'GET',
                followRedirect: true,
                timeout: { request: 15000 },
                retry: { limit: 0 },
                throwHttpErrors: false,
                decompress: false,
                responseType: 'buffer',
                headers: { 'User-Agent': USER_AGENTS[0], Range: 'bytes=0-15' },
                agent: { http: httpAgent, https: httpsAgent },
            });
            const finalUrl = res.url || url;
            const contentType = (res.headers && (res.headers['content-type'] || res.headers['Content-Type'])) || '';
            const statusCode = res.statusCode;
            const statusOk = statusCode === 200 || statusCode === 206;
            const playable = isPlayableMediaUrl(finalUrl, contentType) && hasMediaSignature(res.body);
            const ok = statusOk && playable;
            const definitiveBad = !ok && statusCode < 500;
            last = { url: finalUrl, finalUrl, ok, contentType, statusCode, definitiveBad };
            if (ok || definitiveBad) return last;
        } catch {
            // Network/timeout errors are inconclusive, not proven bad.
            return last;
        }
    }
    return last;
}

// Return up to 3 stable proxy URLs (each rotates to a different fresh CDN
// source at play time). Checking just one fresh source here keeps /stream fast;
// the proxy re-mints tokens on every Range request for the entire playback.
// Falls back to full redirect chain traversal if onestream sources fail.
// Includes automatic domain failover for CDN resilience.
// Runs fallback strategies in parallel with early termination.
async function getStreamUrls(downloadPageUrl) {
    const onestreamUrl = await resolveOnestreamPageUrl(downloadPageUrl);
    const target = onestreamUrl || downloadPageUrl;
    
    // Strategy 1: onestream sources (fastest, freshest)
    const onestreamPromise = onestreamUrl ? tryOnestreamSources(onestreamUrl) : Promise.resolve(null);
    
    // Strategy 2: Direct redirect chain fallback
    const fallbackPromise = tryFallbackChain(downloadPageUrl);
    
    // Strategy 3: Domain failover (run in parallel with fallback)
    const originalDomain = extractDomain(downloadPageUrl);
    const domainFailoverPromises = DOMAIN_FALLBACK_CHAIN
        .filter(d => d !== extractDomain(downloadPageUrl))
        .map(domain => tryDomainFailover(downloadPageUrl, domain));
    
    // Run all strategies in parallel, take first non-null result
    const results = await Promise.allSettled([
        onestreamPromise,
        fallbackPromise,
        ...domainFailoverPromises
    ]);
    
    // Find first successful result
    let result = null;
    for (const r of results) {
        if (r.status === 'fulfilled' && r.value) {
            result = r.value;
            break;
        }
    }
    
    if (!result) {
        recordStreamMetric('all', false);
        return [];
    }
    
    // Record metrics
    if (result.source === 'onestream') recordOnestreamSuccess();
    else if (result.source === 'fallback') recordFallbackSuccess();
    else if (result.source === 'domain-failover') recordDomainFailover();
    recordStreamMetric(result.source, true);
    
    // If we have a working direct source, use it directly instead of proxy
    if (result.url && result.url !== onestreamUrl) {
        return [result.url];
    }
    return [0, 1, 2].map(i => makeProxyUrl(onestreamUrl || downloadPageUrl, i));
}

// Strategy 1: Try onestream sources with ID caching
async function tryOnestreamSources(onestreamUrl) {
    // Extract onestream ID from URL
    const idMatch = onestreamUrl.match(/\/stream\/(?:page|video)\/(\d+)/i);
    const onestreamId = idMatch ? idMatch[1] : null;
    
    // Check cache for working direct URL
    if (onestreamId && onestreamIdCache.has(onestreamId)) {
        const cached = onestreamIdCache.get(onestreamId);
        if (cached.expiresAt > Date.now()) {
            return { source: 'onestream', url: cached.url };
        }
    }
    
    for (let attempt = 0; attempt < 2; attempt++) {
        const sources = await fetchFreshOnestreamSources(onestreamUrl);
        for (const src of sources.slice(0, 3)) {
            const probe = await probeMediaUrl(src);
            if (probe.ok) {
                const workingUrl = probe.url || src;
                
                // Cache the working URL for this onestream ID
                if (onestreamId) {
                    onestreamIdCache.set(onestreamId, {
                        url: workingUrl,
                        expiresAt: Date.now() + ONESTREAM_ID_CACHE_TTL
                    });
                }
                return { source: 'onestream', url: workingUrl };
            }
        }
    }
    return null;
}

// Strategy 2: Direct redirect chain fallback
async function tryFallbackChain(downloadPageUrl) {
    const fallbackUrl = await getStreamUrl(downloadPageUrl);
    if (fallbackUrl) {
        recordFallbackSuccess();
        return { source: 'fallback', url: fallbackUrl };
    }
    return null;
}

// Strategy 3: Domain failover (only for Moviesda URLs)
async function tryDomainFailover(downloadPageUrl, fallbackDomain) {
    // Only apply domain failover to Moviesda URLs
    const urlObj = new URL(downloadPageUrl);
    if (!/moviesda/i.test(urlObj.hostname)) {
        return null;
    }
    
    try {
        urlObj.hostname = fallbackDomain;
        const fallbackUrl = urlObj.href;
        console.log(`[getStreamUrls] Trying domain failover to ${fallbackDomain}`);
        
        const fallbackStreamUrl = await getStreamUrl(fallbackUrl);
        if (fallbackStreamUrl) {
            recordDomainFailover();
            return { source: 'domain-failover', url: fallbackStreamUrl };
        }
    } catch (e) {
        console.log(`[getStreamUrls] Domain failover to ${fallbackDomain} failed:`, e.message);
    }
    return null;
}

async function resolveStreamsFromDownloadPage(downloadPageUrl, textHint = '') {
    const urls = await getStreamUrls(downloadPageUrl);
    const label = (textHint || 'Stream').replace(/isaiDub.?io?s*[-:]?s*/gi, '').replace(/Moviesda.?Mobi?s*/gi, '').trim() || 'Stream';
    const quality = parseQualityFromText(label) || parseQualityFromText(downloadPageUrl) || 'HD';
    return urls.map((url, i) => ({
        url,
        title: i === 0 ? label : `${label} (Source ${i + 1})`,
        quality
    }));
}

async function getStreamUrl(downloadPageUrl) {
    const resolveStartedAt = Date.now();
    console.log('[getStreamUrl] starting for:', downloadPageUrl);

    // The CDN issues single-active signed open.*.xyz URLs: asking for a new
    // token invalidates the previous one. Return the stable open.php redirector
    // (freshly signed on each player request) instead of a final signed URL,
    // and verify it multiple times to confirm repeat plays work.
    const tryCandidate = async (candidate, sourceLabel = 'candidate') => {
        if (!candidate) return null;
        const isRedirector = /(download|open)\.php\?.*(stream=1|dl=)/i.test(candidate);
        const probe = await probeMediaUrl(candidate);
        if (!probe.ok || !probe.url) return null;
        for (let check = 0; check < 2; check++) {
            const recheck = await probeMediaUrl(isRedirector ? candidate : probe.url);
            if (!recheck.ok) return null;
        }
        timing(`stream URL ${downloadPageUrl} (${sourceLabel})`, resolveStartedAt);
        return isRedirector ? candidate : probe.url;
    };

    // Fast path: re-read the onestream player page on EVERY request so the
    // signed CDN token is always fresh (site tokens expire in ~5 minutes).
    const onestreamUrl = await resolveOnestreamPageUrl(downloadPageUrl);
    if (onestreamUrl) {
        for (let attempt = 0; attempt < 3; attempt++) {
            const sources = await fetchFreshOnestreamSources(onestreamUrl);
            for (const src of sources) {
                const ok = await tryCandidate(src, `onestream-${attempt}`);
                if (ok) return ok;
            }
        }
    }

    // Fallback: original chain traversal
    let current = downloadPageUrl;
    let mediaUrl = null;
    const visited = new Set();
    const candidates = [];

    for (let hop = 0; hop < 8; hop++) {
        if (visited.has(current)) break;
        visited.add(current);
        console.log('[getStreamUrl] hop', hop, 'current:', current);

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
            'a[href*="view.kollyview.xyz/open/file/"]',
            'a[href*="moviespage.xyz/download/file/"]',
            'a[href*="southbytes.xyz/open.php"]',
            'a[href*="mvbytes.xyz/open.php"]',
            'a[href*="open.php?dl="]'
        ];
        let next = null;
        for (const selector of selectors) {
            const href = $(selector).first().attr('href');
            if (href) { next = resolveUrl(href, current); console.log('[getStreamUrl] selector', selector, '->', next); break; }
        }
        if (!next) {
            console.log('[getStreamUrl] no next link found, breaking');
            break;
        }
        current = next;
    }

    console.log('[getStreamUrl] candidates collected:', candidates.length);
    // Try collected candidates (from chain) before giving up
    for (const candidate of candidates) {
        console.log('[getStreamUrl] trying candidate:', candidate);
        const ok = await tryCandidate(candidate, 'chain');
        if (ok) return ok;
    }

    mediaUrl = mediaUrl || candidates[candidates.length - 1] || current;

    // Last resort only when probe was inconclusive (network error/timeout).
    // Never return a URL we positively identified as non-media (e.g. Fastly docs).
    if (mediaUrl && !/\.(mp4|m3u8|mkv|webm)(\?|$)/i.test(mediaUrl || '') && !/(download|open)\.php\?.*(stream=1|dl=)/i.test(mediaUrl)) {
        timing(`stream URL ${downloadPageUrl} (unresolved)`, resolveStartedAt);
        return null;
    }
    const probe = await probeMediaUrl(mediaUrl);
    if (probe.ok && probe.url) {
        timing(`stream URL ${downloadPageUrl}`, resolveStartedAt);
        return probe.url;
    }
    if (!probe.definitiveBad && /\.(mp4|m3u8|mkv|webm)(\?|$)/i.test(mediaUrl || '')) {
        timing(`stream URL ${downloadPageUrl} (unverified)`, resolveStartedAt);
        return mediaUrl;
    }

    timing(`stream URL ${downloadPageUrl} (unresolved)`, resolveStartedAt);
    return null;
}

async function traverseFolders(pageUrl, depth = 0, maxDepth = 4, maxStreams = 8, foundCount = { count: 0 }) {
    if (depth > maxDepth) return [];
    if (foundCount.count >= maxStreams) return []; // Early termination

    console.log(`[traverseFolders] depth=${depth} url=${pageUrl} found=${foundCount.count}/${maxStreams}`);
    return cachedRequest(`streams:${pageUrl}`, STREAM_CACHE_TTL, async () => {
        const traversalStartedAt = Date.now();
        if (pageUrl.includes('/download/')) {
            const urls = await getStreamUrls(pageUrl);
            console.log(`[traverseFolders] download page ${pageUrl} -> ${urls.length} urls`);
            const results = urls.map((url, i) => ({ url, title: i === 0 ? 'Stream' : `Stream (Source ${i + 1})`, quality: 'HD' }));
            foundCount.count += results.length;
            return results;
        }

        const downloadLinks = await getDownloadLinks(pageUrl);
        console.log(`[traverseFolders] download links for ${pageUrl}: ${downloadLinks.length}`);
        timing(`download links ${pageUrl}`, traversalStartedAt);
        if (downloadLinks.length > 0) {
            const groups = await mapLimit(downloadLinks.slice(0, 12), 6, async (dl) => {
                try {
                    const urls = await getStreamUrls(dl.url);
                    const title = dl.text.replace(/Moviesda\.?Mobi?\s*/gi, '').trim() || 'Stream';
                    const quality = parseQualityFromText(dl.text) || parseQualityFromText(pageUrl) || 'HD';
                    const results = urls.map((url, i) => ({ url, title: i === 0 ? title : `${title} (Source ${i + 1})`, quality }));
                    foundCount.count += results.length;
                    if (foundCount.count >= maxStreams) return results.slice(0, maxStreams - foundCount.count + results.length);
                    return results;
                } catch {
                    return [];
                }
            });
            const results = groups.flat().filter(g => g && g.url);
            if (foundCount.count >= maxStreams) return results.slice(0, maxStreams);
            return results;
        }

        // Highest-quality folders first: Stremio shows streams in the order returned.
        const folders = (await getFolderLinks(pageUrl))
            .sort((a, b) => qualityScore(parseQualityFromText(b.text) || parseQualityFromText(b.url))
                - qualityScore(parseQualityFromText(a.text) || parseQualityFromText(a.url)))
            .slice(0, 8);
        console.log(`[traverseFolders] folders for ${pageUrl}: ${folders.length} ${folders.map(f => f.text + ' ' + f.url).join(', ')}`);
        timing(`folders ${pageUrl}`, traversalStartedAt);
        const groups = await mapLimit(folders, 8, async (folder) => {
            if (foundCount.count >= maxStreams) return [];
            try {
                const folderStreams = await traverseFolders(folder.url, depth + 1, maxDepth, maxStreams, foundCount);
                return folderStreams.map(s => ({ ...s, title: `${folder.text} - ${s.title}` }));
            } catch {
                return [];
            }
        });
        const results = groups.flat();
        if (foundCount.count >= maxStreams) return results.slice(0, maxStreams);
        return results;
    });
}

// ============ SHARED ADDON (Stremio + Nuvio) ============
// Both apps share the exact same handlers, caches and stream resolution.
// Only the manifest identity differs; Nuvio is also served under /nuvio/*.
const CATALOGS = [
    { type: 'movie', id: 'moviesda-latest', name: 'Moviesda Latest Movies', extra: [{ name: 'skip' }] },
    { type: 'series', id: 'moviesda-latest-series', name: 'Moviesda Latest Series', extra: [{ name: 'skip' }] },
    { type: 'movie', id: 'moviesda-search', name: 'Moviesda Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
    { type: 'series', id: 'moviesda-series-search', name: 'Moviesda Series Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
    { type: 'movie', id: 'dubbed-latest', name: 'IsaiDub Movies', extra: [{ name: 'skip' }] },
    { type: 'series', id: 'dubbed-latest-series', name: 'IsaiDub Series', extra: [{ name: 'skip' }] },
    { type: 'movie', id: 'dubbed-search', name: 'IsaiDub Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
    { type: 'series', id: 'dubbed-series-search', name: 'IsaiDub Series Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] },
    // 5MovieRulz Tamil (magnet/torrent streams via Stremio's built-in WebTorrent)
    { type: 'movie', id: 'movierulz-latest', name: '5MovieRulz Latest Tamil', extra: [{ name: 'skip' }] },
    { type: 'movie', id: 'movierulz-search', name: '5MovieRulz Search', extra: [{ name: 'search', isRequired: true }, { name: 'skip' }] }
];

function buildManifest(flavor = 'stremio') {
    const isNuvio = flavor === 'nuvio';
    return {
        id: isNuvio ? 'org.moviesda.nuvio.addon' : 'org.stremio.moviesda',
        name: isNuvio ? 'Moviesda + IsaiDub (Nuvio)' : 'Moviesda Tamil Movies',
        version: isNuvio ? '2.0.0' : '3.0.0',
        description: isNuvio
            ? 'Tamil Moviesda and IsaiDub dubbed movies/series with direct streams. Nuvio/Stremio addon protocol.'
            : 'Direct Moviesda/IsaiDub streams on Cinemeta movies and series. One shared domain for all users.',
        ...(isNuvio ? { logo: 'https://moviesda-stremio-addon.onrender.com/logo.png' } : {}),
        catalogs: CATALOGS,
        resources: [
            { name: 'catalog', types: ['movie', 'series'], idPrefixes: [] },
            { name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt', 'moviesda:', 'isaidub:', '5movierulz:'] },
            { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'moviesda:', 'isaidub:', '5movierulz:'] }
        ],
        types: ['movie', 'series'],
        idPrefixes: ['moviesda:', 'isaidub:', '5movierulz:'],
        ...(isNuvio ? { behaviorHints: { configurable: false, configurationRequired: false } } : {})
    };
}

function createAddonInterface(flavor = 'stremio') {
    const builder = new addonBuilder(buildManifest(flavor));
    builder.defineCatalogHandler(handleCatalog);
    builder.defineMetaHandler(handleMeta);
    builder.defineStreamHandler(handleStream);
    return builder.getInterface();
}

const handleCatalog = async (args) => {
    const { type, id, extra } = args;
    const query = extra && extra.search;
    console.log('CATALOG args:', JSON.stringify({ type, id, extra }));

    try {
        const config = await getGlobalConfig();
        const domain = config.domain;
        const dubbedDomain = config.dubbedDomain || DEFAULT_DUBBED_DOMAIN;
        const indexData = await getMovieIndex(domain, config.latestUrl, dubbedDomain);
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
                const moviesdaResults = await searchIndex(query, domain, config.latestUrl, dubbedDomain);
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
        } else if (id === 'movierulz-latest') {
            // 5MovieRulz latest Tamil movies (magnet/torrent streams)
            results = await buildMovierulzIndex();
        } else if (id === 'movierulz-search') {
            // 5MovieRulz search
            results = await searchMovierulz(query);
        } else {
            // Fallback: all movies reversed (newest additions last in combined index)
            results = [...allMovies].reverse();
        }

        const skip = parseInt(extra && extra.skip, 10) || 0;
        const filtered = results.filter(r => !type || r.type === type);
        return {
            metas: (skip > 0 ? filtered.slice(skip) : filtered)
                .slice(0, 100)
                .map(r => ({
                    id: r.id.replace(/\/$/, ''),
                    type: r.type,
                    name: r.name,
                    poster: r.poster ? (r.poster.startsWith('http') ? r.poster : `https://${r.id.startsWith('isaidub:') ? dubbedDomain : domain}${r.poster}`) : '',
                    releaseInfo: r.releaseInfo,
                }))
        };
    } catch (err) {
        console.error('Catalog error:', err.message);
        return { metas: [] };
    }
};

const handleMeta = async (args) => {
    const { type, id } = args;
    const config = await getGlobalConfig();
    const domain = config.domain;
    const dubbedDomain = config.dubbedDomain || DEFAULT_DUBBED_DOMAIN;
    let movieUrl;
    if (id.startsWith('isaidub:')) {
        movieUrl = rewriteDubbedUrl(id.replace('isaidub:', ''), dubbedDomain);
    } else if (id.startsWith('5movierulz:')) {
        movieUrl = id.replace('5movierulz:', '');
    } else if (/^tt\d+/.test(id)) {
        movieUrl = await findMoviesdaUrl(type, id, domain, config.latestUrl, dubbedDomain);
        if (!movieUrl) return { meta: { id, type, name: id } };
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

        const posterUrl = poster ? (poster.startsWith('http') ? poster : resolveUrl(poster, movieUrl)) : '';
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
};

const handleStream = async (args) => {
    const startedAt = Date.now();
    const { type, id } = args;
    const config = await getGlobalConfig();
    const domain = config.domain;
    timing('domain', startedAt);

    try {
        const dubbedDomain = config.dubbedDomain || DEFAULT_DUBBED_DOMAIN;
        let movieUrl;
        const episodeMeta = parseEpisodeVideoId(id);
        if (episodeMeta) {
            movieUrl = /isai?dub/i.test(episodeMeta.pageUrl)
                ? rewriteDubbedUrl(episodeMeta.pageUrl, dubbedDomain)
                : rewriteMovieUrl(episodeMeta.pageUrl, domain);
        } else if (id.startsWith('tt')) {
            // Cinemeta search result: map its IMDb ID to the matching Moviesda page.
            movieUrl = await findMoviesdaUrl(type, id, domain, config.latestUrl, dubbedDomain);
            if (!movieUrl) return { streams: [] };
            timing('imdb mapping', startedAt);
        } else if (id.startsWith('moviesda:')) {
            movieUrl = rewriteMovieUrl(id.replace('moviesda:', ''), domain);
        } else if (id.startsWith('isaidub:')) {
            // Dubbed content: rewrite saved links if the owner changed dubbedDomain.
            movieUrl = rewriteDubbedUrl(id.replace('isaidub:', ''), dubbedDomain);
        } else if (id.startsWith('5movierulz:')) {
            // 5MovieRulz Tamil: fetch post page, extract magnet links, return as torrent streams
            const postUrl = id.replace('5movierulz:', '');
            const magnets = await getMovierulzMagnets(postUrl);
            const streams = magnets.map(infoHash => ({
                infoHash,
                title: 'Torrent',
                quality: 'Torrent',
                behaviorHints: { bingeGroup: `movierulz-${id}` }
            }));
            return { streams };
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
};

// ============ 5MOVIERULZ TAMIL (magnet/torrent streams) ============
const MOVIERULZ_BASE = 'https://www.5movierulz.equipment';
const MOVIERULZ_TAMIL_CATEGORIES = [
    '/category/tamil-movies-2026',
    '/category/tamil-movies-2025',
    '/category/tamil-movies-2024',
    '/category/tamil-movies-2023',
    '/category/tamil-movies-2022',
    '/category/tamil-movies-2021',
    '/category/tamil-movies-2020'
];

async function fetchMovierulzHTML(url, timeout = 10000) {
    try {
        const r = await got(url, { timeout: { request: timeout }, headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' } });
        return r.body;
    } catch (e) {
        console.error(`5MovieRulz fetch failed ${url}: ${e.message}`);
        return '';
    }
}

function extractMagnetLinks(html) {
    const magnets = [];
    const magnetRegex = /magnet:\?xt=urn:btih:([a-fA-F0-9]{40})/gi;
    let match;
    while ((match = magnetRegex.exec(html)) !== null) {
        const infoHash = match[1].toLowerCase();
        if (!magnets.includes(infoHash)) magnets.push(infoHash);
    }
    return magnets;
}

function parseTitle(title) {
    if (!title) return { title: '', year: null };
    const yearMatch = title.match(/\((?:19|20)\d{2}\)/);
    const year = yearMatch ? parseInt(yearMatch[1], 10) : null;
    const clean = title.replace(/\((?:19|20)\d{2}\)/, '').replace(/\[Tamil\]/gi, '').replace(/\(Tamil\)/gi, '').trim();
    return { title: clean, year };
}

async function buildMovierulzIndex() {
    const items = [];
    for (const cat of MOVIERULZ_TAMIL_CATEGORIES) {
        const catUrl = MOVIERULZ_BASE + cat + '/';
        const html = await fetchMovierulzHTML(catUrl);
        if (!html) continue;
        const $ = cheerio.load(html);
        $('.boxed.film a[href$=".html"], .film a[href$=".html"]').each((i, el) => {
            const $el = $(el);
            const href = $el.attr('href');
            const title = $el.attr('title') || $el.text() || '';
            if (!href || !/\[tamil\]/i.test(title)) return;
            const fullUrl = href.startsWith('http') ? href : MOVIERULZ_BASE + (href.startsWith('/') ? '' : '/') + href;
            const { title: cleanTitle, year } = parseTitle(title);
            if (cleanTitle) {
                const id = `5movierulz:${fullUrl}`;
                if (!items.some(x => x.id === id)) {
                    items.push({ id, type: 'movie', name: cleanTitle, releaseInfo: year ? String(year) : '', url: fullUrl });
                }
            }
        });
        if (items.length >= 100) break;
    }
    return items;
}

async function searchMovierulz(query) {
    const items = [];
    const q = query.toLowerCase();
    for (const cat of MOVIERULZ_TAMIL_CATEGORIES) {
        const catUrl = MOVIERULZ_BASE + cat + '/';
        const html = await fetchMovierulzHTML(catUrl);
        if (!html) continue;
        const $ = cheerio.load(html);
        $('.boxed.film a[href$=".html"], .film a[href$=".html"]').each((i, el) => {
            const $el = $(el);
            const href = $el.attr('href');
            const title = $el.attr('title') || $el.text() || '';
            if (!href || !/\[tamil\]/i.test(title)) return;
            const clean = title.toLowerCase();
            if (!clean.includes(q) && !clean.includes(q.replace(/\s+/g, '-'))) return;
            const fullUrl = href.startsWith('http') ? href : MOVIERULZ_BASE + (href.startsWith('/') ? '' : '/') + href;
            const { title: cleanTitle, year } = parseTitle(title);
            if (cleanTitle) {
                const id = `5movierulz:${fullUrl}`;
                if (!items.some(x => x.id === id)) {
                    items.push({ id, type: 'movie', name: cleanTitle, releaseInfo: year ? String(year) : '', url: fullUrl });
                }
            }
        });
        if (items.length >= 50) break;
    }
    return items;
}

function magnetToInfoHash(magnet) {
    const m = /xt=urn:btih:([a-fA-F0-9]{40})/i.exec(magnet);
    return m ? m[1].toLowerCase() : null;
}

async function getMovierulzMagnets(postUrl) {
    const html = await fetchMovierulzHTML(postUrl, 12000);
    if (!html) return [];
    return extractMagnetLinks(html);
}

module.exports = { getMovieIndex, searchIndex, traverseFolders, rewriteMovieUrl, rewriteDubbedUrl, findMoviesdaUrl, buildManifest, createAddonInterface, buildMovierulzIndex, searchMovierulz, getMovierulzMagnets, magnetToInfoHash };

// ============ WEB SERVER / INSTALL PAGE ============
function landingPage(host, manifestUrl, domain, flavor) {
    const isNuvio = flavor === 'nuvio';
    const stremioInstallUrl = `stremio://${host}${isNuvio ? '/stremio/manifest.json' : '/manifest.json'}`;
    const nuvioInstallUrl = `nuvio://${host}${isNuvio ? '/manifest.json' : '/nuvio/manifest.json'}`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Moviesda + IsaiDub for Stremio &amp; Nuvio</title>
<style>
  * { box-sizing: border-box; }
  body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
         font-family: 'Segoe UI', Arial, sans-serif; color:#eef0f4;
         background: radial-gradient(circle at 20% 20%, #24304d, #0e1117 60%); }
  .card { width:min(560px,92vw); padding:36px; border-radius:18px; text-align:center;
          background:#181c25; box-shadow:0 20px 60px #0008; border:1px solid #ffffff14; }
  h1 { margin:0 0 6px; font-size:28px; }
  .sub { margin:0 0 24px; color:#9aa4b8; font-size:14px; }
  .domain { background:#0d1016; border:1px solid #ffffff18; border-radius:10px;
            padding:12px 16px; margin:18px 0 26px; font-size:14px; }
  .domain b { color:#7ee2b8; font-family:Consolas,monospace; }
  a.btn { display:block; width:100%; padding:15px; margin:10px 0; border-radius:10px;
          text-decoration:none; font-weight:700; font-size:16px; }
  .primary { background:#8a5aab; color:#fff; }
  .secondary { background:#2d3342; color:#eef0f4; border:1px solid #ffffff20; }
  .manifest { margin-top:22px; font-size:12px; color:#788298; word-break:break-all; }
  .manifest code { color:#a9b6cf; }
</style>
</head>
<body>
<div class="card">
  <h1>🎬 Moviesda + IsaiDub</h1>
  <p class="sub">Tamil movies &amp; web series · highest quality first · one shared backend</p>
  <div class="domain">Shared site domains: <b>${domain}</b></div>
  <a class="btn primary" href="${stremioInstallUrl}">Install in Stremio</a>
  <a class="btn secondary" href="${nuvioInstallUrl}">Install in Nuvio</a>
  <p class="sub" style="margin-top:14px">One shared install link for everyone. The domain is updated globally by the addon owner.</p>
  <p class="manifest">Direct addon URL:<br><code>${manifestUrl}</code></p>
</div>
</body>
</html>`;
}

if (require.main === module) {
    // Render sets RENDER_SERVICE_NAME; also allow explicit ADDON_FLAVOR override.
    const flavor = process.env.ADDON_FLAVOR
        || (process.env.RENDER_SERVICE_NAME === 'moviesda-nuvio-addon' ? 'nuvio' : 'stremio');
    const rootInterface = createAddonInterface(flavor);
    const nuvioInterface = createAddonInterface('nuvio');
    const stremioInterface = createAddonInterface('stremio');

    const app = express();
    app.set('trust proxy', true);

    // Nuvio expects CORS and Cache-Control on every response; harmless for Stremio too.
    app.use((req, res, next) => {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
        if (req.path.startsWith('/stream/')) {
            res.setHeader('Cache-Control', 'public, max-age=30');
        } else {
            res.setHeader('Cache-Control', 'public, max-age=300');
        }
        if (req.method === 'OPTIONS') return res.sendStatus(204);
        next();
    });

    // Serve VyseTV plugin files (repo.json, plugins/*, tools/*)
    app.use('/vysetv', express.static(path.join(__dirname, 'vysetv')));

    // Default: 302 to a fresh verified CDN URL on every play/seek/retry.
    // Uses negligible Render bandwidth, so free Hobby workspaces stay online.
    app.all('/media/:key/:idx?', async (req, res) => {
        const target = decodeMediaKey(req.params.key);
        if (!target) return res.status(400).end('invalid media key');
        const idx = Math.max(0, parseInt(req.params.idx, 10) || 0);
        await redirectToFreshSource(target, idx, res);
    });

    // Opt-in full byte relay (MEDIA_PROXY_RELAY=1) for Pro/paid Render plans:
    // re-mints tokens and resumes mid-transfer if the CDN drops the connection.
    app.all('/relay/:key/:idx?', async (req, res) => {
        const target = decodeMediaKey(req.params.key);
        if (!target) return res.status(400).end('invalid media key');
        const idx = Math.max(0, parseInt(req.params.idx, 10) || 0);
        await pipeUpstreamMedia(target, req, res, req.method === 'HEAD', idx);
    });

    // Nuvio alias under /nuvio/* shares the exact same handlers and caches.
    app.use('/nuvio', getRouter(nuvioInterface));
    // Also expose /stremio/* when the root service is in Nuvio mode.
    app.use('/stremio', getRouter(stremioInterface));
    app.use('/', getRouter(rootInterface));

    // Serve static landing page with dynamic domain injection
    app.get('/', async (req, res) => {
        try {
            const config = await getGlobalConfig();
            const manifestUrl = `${req.protocol}://${req.get('host')}/manifest.json`;
            const domain = `${config.domain} + ${config.dubbedDomain || DEFAULT_DUBBED_DOMAIN}`;
            
            // Read the static HTML and inject dynamic values
            const landingHtml = fs.readFileSync(path.join(__dirname, 'public', 'landing.html'), 'utf8')
                .replace(/\$\{domain\}/g, domain)
                .replace(/\$\{manifestUrl\}/g, manifestUrl)
                .replace(/\$\{host\}/g, req.get('host'));
            
            res.setHeader('content-type', 'text/html; charset=utf-8');
            res.end(landingHtml);
        } catch (err) {
            res.status(500).send(err.message);
        }
    });

    // Old custom-domain links now lead everyone back to the one shared page.
    app.get('/configure', (req, res) => res.redirect('/'));

    // Enhanced health endpoint with stream validation and metrics
    app.get('/health', async (req, res) => {
        const config = await getGlobalConfig();
        const domain = config.domain;
        const dubbedDomain = config.dubbedDomain;
        
        // Optional: validate a test stream (can be disabled with ?fast=1)
        let streamValidation = { tested: false, ok: null, latency: null, error: null };
        if (req.query.fast !== '1') {
            const testStart = Date.now();
            try {
                // Test a known good stream from catalog
                const testId = 'isaidub:https://isaidubmovies.com/movie/mission-cross-2-2026-tamil-dubbed-movie/';
                const encodedId = encodeURIComponent(testId);
                const testUrl = `${req.protocol}://${req.get('host')}/stream/movie/${encodedId}.json`;
                const testRes = await fetch(testUrl, { timeout: 5000 });
                const testData = await testRes.json();
                streamValidation = {
                    tested: true,
                    ok: testData.streams && testData.streams.length > 0,
                    latency: Date.now() - testStart,
                    error: testData.streams && testData.streams.length > 0 ? null : 'No streams returned'
                };
            } catch (e) {
                streamValidation = {
                    tested: true,
                    ok: false,
                    latency: Date.now() - testStart,
                    error: e.message
                };
            }
        }

        res.json({
            ok: true,
            flavor,
            version: buildManifest(flavor).version,
            domain,
            dubbedDomain,
            configUrl: CONFIG_URL,
            nuvioManifest: '/nuvio/manifest.json',
            stremioManifest: '/stremio/manifest.json',
            streamValidation,
            metrics: getMetrics(),
            cdnHosts: CDN_HOSTS,
            domainFallbackChain: DOMAIN_FALLBACK_CHAIN
        });
    });

    // Metrics endpoint for monitoring
    app.get('/metrics', async (req, res) => {
        res.json({
            ...getMetrics(),
            timestamp: Date.now(),
            config: {
                cdnTokenTtlMs: CDN_TOKEN_TTL_MS,
                streamCacheTtl: STREAM_CACHE_TTL,
                cdnHosts: CDN_HOSTS,
                domainFallbackChain: DOMAIN_FALLBACK_CHAIN
            }
        });
    });

    // Debug endpoint for stream debugging
    app.get('/debug/stream', async (req, res) => {
        const { url } = req.query;
        if (!url) {
            return res.status(400).json({ error: 'url parameter required' });
        }
        try {
            const probe = await probeMediaUrl(url);
            res.json({ url, ...probe });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    scheduleAutoRefresh();
    // Warm catalog cache in background so first live users get fresh data.
    refreshCatalogCaches('startup').catch(() => {});
    const port = process.env.PORT || 7000;
    app.listen(port, () => {
        console.log(`Moviesda Shared Addon (${flavor} v${buildManifest(flavor).version}) listening on port ${port}`);
        console.log(`Install page:       http://localhost:${port}/`);
        console.log(`Root manifest:      http://localhost:${port}/manifest.json`);
        console.log(`Nuvio manifest:     http://localhost:${port}/nuvio/manifest.json`);
        console.log(`Stremio manifest:   http://localhost:${port}/stremio/manifest.json`);
        console.log(`Global config:      ${CONFIG_URL}`);
    });
}

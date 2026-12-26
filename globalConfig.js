const got = require('got').default;

// One public JSON file owned by the addon owner. Every install reads this,
// so changing the file changes the domain for all users.
// Supported formats:
//   "moviesda37.com"
//   { "domain": "moviesda37.com", "dubbedDomain": "isaidubmovies.com", "latestUrl": "/moviesda-tamil-movies-2026/" }
const DEFAULT_CONFIG_URL = 'https://raw.githubusercontent.com/tharun-37/moviesda-config/main/config.json';
const DEFAULT_DUBBED_DOMAIN = 'isaidubmovies.com';
const CONFIG_URL = process.env.GLOBAL_CONFIG_URL || DEFAULT_CONFIG_URL;
const CACHE_MS = 60 * 1000;
const FAILURE_CACHE_MS = 5 * 60 * 1000;

function toApiUrl(rawUrl) {
    const match = rawUrl.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!match) return null;
    const [, owner, repo, branch, filePath] = match;
    return `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`;
}

function toCdnUrl(rawUrl) {
    const match = rawUrl.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!match) return null;
    const [, owner, repo, branch, filePath] = match;
    return `https://cdn.jsdelivr.net/gh/${owner}/${repo}@${branch}/${filePath}`;
}

function toGithubRawUrl(rawUrl) {
    const match = rawUrl.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!match) return null;
    const [, owner, repo, branch, filePath] = match;
    return `https://github.com/${owner}/${repo}/raw/${branch}/${filePath}`;
}

const API_URL = toApiUrl(CONFIG_URL);
const CDN_URL = toCdnUrl(CONFIG_URL);
const GITHUB_RAW_URL = toGithubRawUrl(CONFIG_URL);

let cachedConfig = null;
let fetchedAt = 0;
let etag = null;
let lastFailureAt = 0;

function normalizeDomain(value) {
    if (!value || typeof value !== 'string') return null;
    const cleaned = value.trim()
        .replace(/^\uFEFF/, '')
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/^www\./i, '')
        .toLowerCase();
    return /^[a-z0-9.-]+$/.test(cleaned) ? cleaned : null;
}

function parseConfigBody(body) {
    let config = {
        domain: 'moviesda37.com',
        dubbedDomain: DEFAULT_DUBBED_DOMAIN,
        latestUrl: '/moviesda-tamil-movies-2026/'
    };
    try {
        const parsed = JSON.parse(body.replace(/^\uFEFF/, ''));
        if (typeof parsed === 'string') {
            // Old format: plain text or JSON string with just domain
            config.domain = normalizeDomain(parsed);
        } else if (parsed && typeof parsed === 'object') {
            // Shared config: { domain, dubbedDomain, latestYear, latestUrl }
            config.domain = normalizeDomain(parsed.domain || parsed.moviesdaDomain) || config.domain;
            config.dubbedDomain = normalizeDomain(
                parsed.dubbedDomain || parsed.isaidubDomain || parsed.isadubDomain || parsed.dubbed || parsed.isaidub
            ) || config.dubbedDomain;
            config.latestUrl = parsed.latestUrl || config.latestUrl;
        }
    } catch {
        // plain text config, e.g. moviesda37.com
        config.domain = normalizeDomain(body) || config.domain;
    }
    return config;
}

async function fetchViaApi() {
    if (!API_URL) throw new Error('no GitHub API URL');
    const headers = {
        'User-Agent': 'moviesda-stremio-addon',
        Accept: 'application/vnd.github+json',
        'Cache-Control': 'no-cache',
    };
    if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
    if (etag) headers['If-None-Match'] = etag;

    const response = await got(API_URL, {
        headers,
        timeout: { request: 5000 },
        retry: { limit: 0 },
        throwHttpErrors: false,
        cache: false,
    });

    if (response.statusCode === 304) return null; // unchanged; no rate-limit cost
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.statusCode}`);

    etag = response.headers.etag || null;
    const payload = JSON.parse(response.body);
    return Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8');
}

async function fetchViaPlain(url, label) {
    if (!url) throw new Error(`no ${label} URL`);
    const separator = url.includes('?') ? '&' : '?';
    // Cache-bust: an owner change must reach every install quickly.
    const response = await got(`${url}${separator}t=${Date.now()}`, {
        headers: {
            'User-Agent': 'moviesda-stremio-addon',
            'Cache-Control': 'no-cache',
        },
        timeout: { request: 5000 },
        retry: { limit: 0 },
        throwHttpErrors: false,
        cache: false,
    });

    if (!response.ok) throw new Error(`${label} HTTP ${response.statusCode}`);
    return response.body;
}

async function fetchConfigBody() {
    const errors = [];

    // GitHub API with ETag is authoritative and immediately reflects commits;
    // 304 Not Modified does not consume API rate limit.
    if (API_URL) {
        try {
            const body = await fetchViaApi();
            if (body) return body;
            if (cachedConfig) return JSON.stringify(cachedConfig);
        } catch (err) {
            errors.push(err.message);
        }
    }

    // raw.githubusercontent.com / github.com / jsDelivr may cache @main for up
    // to 5 minutes, so they are fallbacks only.
    for (const [url, label] of [
        [CONFIG_URL, 'raw'],
        [GITHUB_RAW_URL, 'github.com raw'],
        [CDN_URL, 'jsDelivr'],
    ]) {
        if (!url) continue;
        try {
            return await fetchViaPlain(url, label);
        } catch (err) {
            errors.push(err.message);
        }
    }

    throw new Error(errors.join(' | '));
}

async function getGlobalConfig(force = false) {
    const ttl = lastFailureAt ? FAILURE_CACHE_MS : CACHE_MS;
    if (!force && cachedConfig && Date.now() - fetchedAt < ttl) {
        return cachedConfig;
    }

    try {
        const body = await fetchConfigBody();
        const config = parseConfigBody(body);
        if (config.domain) {
            cachedConfig = config;
            fetchedAt = Date.now();
            lastFailureAt = 0;
            return config;
        }
        throw new Error('config contained no valid domain');
    } catch (err) {
        const shouldLog = !lastFailureAt || Date.now() - lastFailureAt >= FAILURE_CACHE_MS;
        if (shouldLog) console.error(`Could not fetch global config: ${err.message}`);
        lastFailureAt = Date.now();
        fetchedAt = Date.now();
    }

    // Last known value keeps existing users working if GitHub is briefly down.
    return cachedConfig || {
        domain: normalizeDomain(process.env.MOVIESDA_DOMAIN) || 'moviesda37.com',
        dubbedDomain: normalizeDomain(process.env.DUBBED_DOMAIN || process.env.ISADUB_DOMAIN) || DEFAULT_DUBBED_DOMAIN,
        latestUrl: '/moviesda-tamil-movies-2026/'
    };
}

// Backward compatibility alias
async function getGlobalDomain(force = false) {
    const config = await getGlobalConfig(force);
    return config.domain;
}

module.exports = { getGlobalDomain, getGlobalConfig, CONFIG_URL, DEFAULT_DUBBED_DOMAIN };

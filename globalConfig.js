const got = require('got').default;

// One public JSON file owned by the addon owner. Every install reads this,
// so changing the file changes the domain for all users.
// Supported formats:
//   "moviesda37.com"
//   { "domain": "moviesda37.com" }
const DEFAULT_CONFIG_URL = 'https://raw.githubusercontent.com/tharun-37/moviesda-config/main/domain.json';
const CONFIG_URL = process.env.GLOBAL_CONFIG_URL || DEFAULT_CONFIG_URL;
const CACHE_MS = 30 * 1000;

// raw.githubusercontent.com caches branch URLs for minutes, so read through
// the GitHub contents API (with ETag/304 support) when the URL is a GitHub raw URL.
function toApiUrl(rawUrl) {
    const match = rawUrl.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!match) return null;
    const [, owner, repo, branch, filePath] = match;
    return `https://api.github.com/repos/${owner}/${repo}/contents/${filePath}?ref=${branch}`;
}

const API_URL = toApiUrl(CONFIG_URL);

let cachedDomain = null;
let fetchedAt = 0;
let etag = null;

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
    let raw = body;
    try {
        const parsed = JSON.parse(body.replace(/^\uFEFF/, ''));
        raw = typeof parsed === 'string' ? parsed : (parsed.domain || parsed.moviesdaDomain);
    } catch {
        // plain text config, e.g. moviesda37.com
    }
    return normalizeDomain(raw);
}

async function fetchConfigBody() {
    const headers = {
        'User-Agent': 'moviesda-stremio-addon',
        Accept: 'application/vnd.github+json',
    };
    if (etag) headers['If-None-Match'] = etag;

    const response = await got(API_URL || `${CONFIG_URL}?t=${Date.now()}`, {
        headers,
        timeout: { request: 10000 },
        retry: { limit: 1 },
        throwHttpErrors: false,
        cache: false,
    });

    if (response.statusCode === 304) return null; // unchanged; 304s don't count against GitHub's rate limit
    if (!response.ok) throw new Error(`HTTP ${response.statusCode}`);

    if (API_URL) {
        etag = response.headers.etag || null;
        const payload = JSON.parse(response.body);
        return Buffer.from(payload.content.replace(/\s/g, ''), 'base64').toString('utf8');
    }
    return response.body;
}

async function getGlobalDomain(force = false) {
    if (!force && cachedDomain && Date.now() - fetchedAt < CACHE_MS) {
        return cachedDomain;
    }

    try {
        const body = await fetchConfigBody();
        if (body === null) {
            fetchedAt = Date.now();
            return cachedDomain || normalizeDomain(process.env.MOVIESDA_DOMAIN) || 'moviesda37.com';
        }
        const domain = parseConfigBody(body);
        if (domain) {
            cachedDomain = domain;
            fetchedAt = Date.now();
            return domain;
        }
        console.error(`Global config contained no valid domain: ${body.slice(0, 120)}`);
    } catch (err) {
        console.error(`Could not fetch global domain (${CONFIG_URL}): ${err.message}`);
    }

    return cachedDomain || normalizeDomain(process.env.MOVIESDA_DOMAIN) || 'moviesda37.com';
}

async function resolveDomain(config) {
    const userDomain = normalizeDomain(config && config.domain);
    return userDomain || getGlobalDomain();
}

module.exports = { getGlobalDomain, resolveDomain, CONFIG_URL };

const got = require('got').default;

// One public JSON file owned by the addon owner. Every install reads this,
// so changing the file changes the domain for all users.
// Supported formats:
//   "moviesda37.com"
//   { "domain": "moviesda37.com" }
const DEFAULT_CONFIG_URL = 'https://raw.githubusercontent.com/tharun-37/moviesda-config/main/domain.json';
const CONFIG_URL = process.env.GLOBAL_CONFIG_URL || DEFAULT_CONFIG_URL;
const CACHE_MS = 30 * 1000;

let cachedDomain = null;
let fetchedAt = 0;

function normalizeDomain(value) {
    if (!value || typeof value !== 'string') return null;
    const cleaned = value.trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/.*$/, '')
        .replace(/^www\./i, '')
        .toLowerCase();
    return /^[a-z0-9.-]+$/.test(cleaned) ? cleaned : null;
}

async function getGlobalDomain(force = false) {
    if (!force && cachedDomain && Date.now() - fetchedAt < CACHE_MS) {
        return cachedDomain;
    }

    try {
        const body = await got(`${CONFIG_URL}?t=${Date.now()}`, {
            timeout: { request: 10000 },
            retry: { limit: 1 },
            headers: { 'User-Agent': 'moviesda-stremio-addon' },
        }).then(r => r.body);

        let raw = body;
        try {
            const parsed = JSON.parse(body.replace(/^\uFEFF/, ''));
            raw = typeof parsed === 'string' ? parsed : (parsed.domain || parsed.moviesdaDomain);
        } catch {
            // plain-text JSON string, e.g. "moviesda37.com"
        }

        const domain = normalizeDomain(raw);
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

// VyseTV plugin: 1TamilMV.ch - Tamil, Telugu, Malayalam, Hindi, Kannada, English movies & series.
// Forum-based site with torrent/magnet links. Returns magnet links for VyseTV's built-in torrent engine.
var BASE = 'https://www.1tamilmv.ch';

var FORUMS = {
    'tamil': { id: 9, name: 'Tamil', url: '/index.php?/forums/forum/9-tamil-language/' },
    'telugu': { id: 22, name: 'Telugu', url: '/index.php?/forums/forum/22-telugu-language/' },
    'hindi': { id: 56, name: 'Hindi', url: '/index.php?/forums/forum/56-hindi-language/' },
    'malayalam': { id: 34, name: 'Malayalam', url: '/index.php?/forums/forum/34-malayalam-language/' },
    'kannada': { id: 67, name: 'Kannada', url: '/index.php?/forums/forum/67-kannada-language/' },
    'english': { id: 45, name: 'English', url: '/index.php?/forums/forum/45-english-language/' },
    'multi': { id: 17, name: 'Multi Audio', url: '/index.php?/forums/forum/17-hollywood-movies-in-multi-audios/' }
};

async function fetchHTML(url, timeout = 15000) {
    try {
        var r = await http(url, { method: 'GET', timeout: timeout });
        if (r.status === 200 && r.text) return r.text;
    } catch (e) {}
    return '';
}

function qualityOf(text) {
    var s = String(text || '');
    if (/(2160|4k)/i.test(s)) return '2160p';
    if (/1080/i.test(s)) return '1080p';
    if (/720/i.test(s)) return '720p';
    if (/480/i.test(s)) return '480p';
    if (/360/i.test(s)) return '360p';
    return 'HD';
}

function absolute(href, base) {
    if (!href) return '';
    if (/^https?:\/\//i.test(href)) return href;
    var m = /^(https?:\/\/[^/]+)/i.exec(base || '');
    if (!m) return href;
    return m[1] + (href.charAt(0) === '/' ? '' : '/') + href;
}

function buildSearchQueries(query) {
    var names = [query.title, query.originalTitle].concat(query.titles || []).filter(Boolean);
    var out = [];
    var seen = {};
    for (var i = 0; i < names.length; i++) {
        var n = names[i].replace(/[^\w\s-]/g, ' ').replace(/\s+/g, ' ').trim();
        if (!n || seen[n.toLowerCase()]) continue;
        seen[n.toLowerCase()] = 1;
        out.push(n);
        var plain = n.split(/[:–—]/)[0].trim();
        if (plain !== n && plain.length >= 4 && !seen[plain.toLowerCase()]) {
            seen[plain.toLowerCase()] = 1;
            out.push(plain);
        }
    }
    if (query.year && names.length) {
        out.push(names[0] + ' ' + query.year);
        var head = names[0].split(/[:–—]/)[0].trim();
        if (head !== names[0]) out.push(head + ' ' + query.year);
    }
    return out.slice(0, 8);
}

async function searchForum(forumUrl, query) {
    var items = [];
    var qs = buildSearchQueries(query);
    for (var i = 0; i < qs.length; i++) {
        var searchUrl = BASE + '/index.php?/search/&q=' + encodeURIComponent(qs[i]) + '&type=forums_topic';
        var html = await fetchHTML(searchUrl, 15000);
        if (!html) continue;
        var doc = parseHtml(html);
        var links = doc.select('a[href*="/forums/topic/"]');
        for (var j = 0; j < links.length; j++) {
            var href = links[j].attr('href');
            var title = links[j].attr('title') || links[j].text() || '';
            if (!href || !title) continue;
            var fullUrl = absolute(href, BASE);
            var info = typeof parseTitle === 'function' ? parseTitle(title) : { title: title, year: null };
            if (query.year && info.year && Math.abs(info.year - query.year) > 2) continue;
            items.push({ name: info.title || title, year: info.year, url: fullUrl, raw: title });
            if (items.length >= 30) break;
        }
        if (items.length >= 30) break;
    }
    return items;
}

async function findPost(q) {
    var allItems = [];
    var promises = [];
    for (var key in FORUMS) {
        promises.push(searchForum(BASE + FORUMS[key].url, q));
    }
    var results = await Promise.all(promises);
    for (var r = 0; r < results.length; r++) allItems.push.apply(allItems, results[r]);
    if (typeof bestMatch === 'function') {
        return bestMatch(allItems, q, function (it) { return { title: it.name, year: it.year }; });
    }
    var want = normTitle ? normTitle(q.title) : String(q.title || '').toLowerCase();
    for (var k = 0; k < allItems.length; k++) {
        var n = normTitle ? normTitle(allItems[k].name) : allItems[k].name.toLowerCase();
        if (n === want) return allItems[k];
    }
    return null;
}

async function getTopicPage(url) {
    return await fetchHTML(url, 15000);
}

function extractMagnetLinks(html) {
    var mags = html.match(/magnet:\?xt=urn:btih:[a-fA-F0-9]{40}[^"'\s<>]*/gi) || [];
    return mags;
}

function extractTorrentAttachments(html) {
    var torrents = html.match(/attachment\.php\?id=\d+[^"'\s<>]*/gi) || [];
    return torrents.map(function (u) { return absolute(u, BASE); });
}

function extractDirectLinks(html) {
    var direct = html.match(/https?:\/\/www\.cyberloom\.cloud\/l\/[a-zA-Z0-9]+/gi) || [];
    return direct;
}

async function getMagnetsForPost(postUrl) {
    var html = await fetchHTML(postUrl, 15000);
    if (!html) return [];
    var mags = extractMagnetLinks(html);
    var torrents = extractTorrentAttachments(html);
    var direct = extractDirectLinks(html);
    return { magnets: mags, torrents: torrents, direct: direct };
}

// VyseTV plugin contract: return magnet/torrent links for VyseTV's built-in torrent engine
async function getStreams(q) {
    if (q.isTv) return []; // Series support can be added later

    var post = await findPost(q);
    if (!post) return [];

    var downloads = await getMagnetsForPost(post.url);
    var out = [];
    var seen = {};

    // Magnet links (highest priority for VyseTV torrent engine)
    for (var i = 0; i < downloads.magnets.length && out.length < 8; i++) {
        var m = downloads.magnets[i];
        if (seen[m]) continue;
        seen[m] = 1;
        out.push({
            url: m,
            type: 'magnet',
            quality: qualityOf(post.raw),
            server: '1TamilMV',
            audio: 'Multi',
            label: post.raw
        });
    }

    // Torrent file attachments
    for (var j = 0; j < downloads.torrents.length && out.length < 8; j++) {
        var t = downloads.torrents[j];
        if (seen[t]) continue;
        seen[t] = 1;
        out.push({
            url: t,
            type: 'torrent',
            quality: qualityOf(post.raw),
            server: '1TamilMV',
            audio: 'Multi',
            label: post.raw + ' (torrent)'
        });
    }

    // Direct links (cyberloom.cloud) - VyseTV can follow redirects
    for (var k = 0; k < downloads.direct.length && out.length < 8; k++) {
        var d = downloads.direct[k];
        if (seen[d]) continue;
        seen[d] = 1;
        out.push({
            url: d,
            type: 'mp4',
            quality: qualityOf(post.raw),
            server: '1TamilMV Direct',
            audio: 'Multi',
            label: post.raw + ' (direct)'
        });
    }

    console.log('1tamilmv: ' + post.name + ' -> ' + out.length + ' sources');
    return out;
}
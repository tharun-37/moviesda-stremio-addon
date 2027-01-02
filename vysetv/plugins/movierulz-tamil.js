// VyseTV plugin: 5movierulz.equipment - Tamil originals only.
// Searches the site's Tamil year categories, then extracts the post's player
// links (embedded `locations` array + "VERIFIED SERVER SOURCE" mirror buttons)
// and returns DIRECT HLS/MP4 streams when a host serves one directly.
// VyseTV does not play magnet links from plugins (it has its own torrent engine),
// so torrent-only posts return [].
var BASE = 'https://www.5movierulz.equipment';
var TAMIL_CATEGORIES = [
  '/category/tamil-movies-2026',
  '/category/tamil-movies-2025',
  '/category/tamil-movies-2024',
  '/category/tamil-movies-2023',
  '/category/tamil-movies-2022',
  '/category/tamil-movies-2021',
  '/category/tamil-movies-2020'
];

async function fetchText(url, timeout) {
  try {
    var r = await http(url, { method: 'GET', timeout: timeout || 10000 });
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

async function findPost(q) {
  var listings = [];
  var start = 0;
  if (q.year) {
    for (var c = 0; c < TAMIL_CATEGORIES.length; c++) {
      if (parseInt(TAMIL_CATEGORIES[c].slice(-4), 10) >= q.year) break;
      start = c;
    }
  }
  for (var i = start; i < TAMIL_CATEGORIES.length; i++) {
    var catUrl = BASE + TAMIL_CATEGORIES[i] + '/';
    var html = await fetchText(catUrl, 10000);
    if (!html) continue;
    var doc = parseHtml(html);
    var boxes = doc.select('div.boxed.film a[href$=".html"]');
    for (var j = 0; j < boxes.length; j++) {
      var href = boxes[j].attr('href');
      var title = boxes[j].attr('title') || boxes[j].text() || '';
      if (!href || !/\[tamil\]/i.test(title)) continue; // Tamil only, skip dubbed
      if (href.indexOf(BASE) !== 0) href = BASE + (href.charAt(0) === '/' ? '' : '/') + href;
      var info = typeof parseTitle === 'function' ? parseTitle(title) : { title: title, year: null };
      listings.push({ name: info.title || title, year: info.year, url: href, raw: title });
    }
    if (listings.length >= 20) break;
  }
  // Use VyseTV's bestMatch helper
  if (typeof bestMatch === 'function') {
    return bestMatch(listings, q, function (it) { return { title: it.name, year: it.year }; });
  }
  var want = typeof normTitle === 'function' ? normTitle(q.title) : String(q.title || '').toLowerCase();
  for (var k = 0; k < listings.length; k++) {
    var n = typeof normTitle === 'function' ? normTitle(listings[k].name) : listings[k].name.toLowerCase();
    if (n === want) return listings[k];
  }
  return null;
}

function playerLocations(html) {
  var out = [];
  var seen = {};
  function add(u) {
    u = String(u || '').replace(/\s+/g, '');
    if (typeof unescapeHtml === 'function') u = unescapeHtml(u);
    if (!/^https?:\/\//i.test(u) || seen[u]) return;
    seen[u] = 1;
    out.push(u);
  }
  // Embedded iframe player list: var locations = ["...", "..."];
  var scripts = parseHtml(html).select('script');
  for (var i = 0; i < scripts.length; i++) {
    var data = scripts[i].data() || '';
    var m = /var\s+locations\s*=\s*(\[[\s\S]*?\])\s*;/i.exec(data);
    if (!m) continue;
    try {
      var arr = JSON.parse(m[1].replace(/\\\//g, '/'));
      if (Array.isArray(arr)) for (var j = 0; j < arr.length; j++) add(arr[j]);
    } catch (e) {}
  }
  // Mirror link buttons (shortlinks / embedded hosts), which may contain newlines.
  var links = parseHtml(html).select('a.stream-link-btn[href]');
  for (var k = 0; k < links.length; k++) add(links[k].attr('href'));
  return out;
}

function extractDirectMedia(body, url) {
  var nodes = parseHtml(body).select('source[src], video[src]');
  for (var i = 0; i < nodes.length; i++) {
    var src = nodes[i].attr('src');
    if (src && /^https?:\/\//i.test(src) && /\.(?:m3u8|mp4|mkv|webm)(?:[?&#]|$)/i.test(src)) {
      return { url: src, type: /\.m3u8/i.test(src) ? 'hls' : 'mp4' };
    }
  }
  var m = /(https?:\/\/[^"'\s<>]+\.m3u8[^"'\s<>]*)/i.exec(body);
  if (m) return { url: typeof unescapeHtml === 'function' ? unescapeHtml(m[1]) : m[1], type: 'hls' };
  var p = /(https?:\/\/[^"'\s<>]+\.(?:mp4|mkv|webm)[^"'\s<>]*)/i.exec(body);
  if (p) return { url: typeof unescapeHtml === 'function' ? unescapeHtml(p[1]) : p[1], type: 'mp4' };
  // Direct media response (the URL itself is the file, no HTML player page).
  if (/\.(?:m3u8|mp4|mkv|webm)(?:[?&#]|$)/i.test(url)) {
    return { url: url, type: /\.m3u8/i.test(url) ? 'hls' : 'mp4' };
  }
  return null;
}

async function getStreams(q) {
  if (q.isTv) return [];
  var post = await findPost(q);
  if (!post) return [];
  var html = await fetchText(post.url, 12000);
  if (!html) return [];

  var candidates = playerLocations(html);
  var out = [];
  var seen = {};
  for (var i = 0; i < candidates.length && out.length < 6; i++) {
    var u = candidates[i];
    var r = await http(u, { method: 'GET', timeout: 7000 });
    if (r.status !== 200 || !r.text) continue;
    var media = extractDirectMedia(r.text, r.url || u);
    if (!media || seen[media.url]) continue;
    seen[media.url] = 1;
    out.push({
      url: media.url,
      type: media.type,
      quality: qualityOf(post.raw),
      server: '5MovieRulz Tamil',
      audio: 'Tamil',
      label: post.raw.replace(/\[tamil\]/i, '').trim()
    });
  }
  console.log('movierulz-tamil: ' + post.name + ' -> ' + out.length + ' direct streams');
  return out;
}
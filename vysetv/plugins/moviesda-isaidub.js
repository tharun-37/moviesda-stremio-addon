// VyseTV plugin: Moviesda + IsaiDub (Tamil originals and Tamil dubbed movies).
// Reads the same shared config JSON as the Stremio/Nuvio addon, so domain
// changes in tharun-37/moviesda-config apply here too without reinstalling.
var CONFIG_URL = 'https://raw.githubusercontent.com/tharun-37/moviesda-config/main/config.json';
var DEFAULT_CFG = {
  domain: 'moviesda38.com',
  dubbedDomain: 'isaidubmovies.com',
  latestUrl: '/moviesda-tamil-movies-2026/'
};

async function getConfig() {
  var cfg = {};
  for (var k in DEFAULT_CFG) cfg[k] = DEFAULT_CFG[k];
  try {
    var r = await http(CONFIG_URL, { method: 'GET', timeout: 6000 });
    if (r.status === 200 && r.text) {
      var j = JSON.parse(r.text);
      if (j && j.domain) cfg.domain = String(j.domain).replace(/^https?:\/\/|\/$/g, '');
      if (j && j.dubbedDomain) cfg.dubbedDomain = String(j.dubbedDomain).replace(/^https?:\/\/|\/$/g, '');
      if (j && j.latestUrl) cfg.latestUrl = String(j.latestUrl);
    }
  } catch (e) { console.log('config fallback: ' + (e && e.message)); }
  return cfg;
}

function slugInfo(slug) {
  var s = String(slug || '').replace(/\.html$/i, '').replace(/^\/+|\/+$/g, '')
          .replace(/^.*\//, '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  var year = null;
  var ym = /(?:^| )((?:19|20)\d\d)(?= |$)/.exec(s);
  if (ym) { year = +ym[1]; s = s.replace(ym[0], ' ').replace(/\s+/g, ' ').trim(); }
  s = s.replace(/\b(tamil dubbed movie|tamil movie|tamil dubbed web series|hdrip|hdtc|dvdscr|webrip|1080p|720p|480p|360p|hd|original|dubbed|tamil)\b/gi, ' ')
       .replace(/\s+/g, ' ').trim();
  return { title: s, year: year };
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

function qualityRank(text) {
  var q = qualityOf(text);
  return ({ '2160p': 4, '1080p': 3, '720p': 2, '480p': 1, '360p': 0 })[q] || 1;
}

async function page(url) {
  var r = await http(url, { method: 'GET', timeout: 12000 });
  if (r.status !== 200 || !r.text) return '';
  return r.text;
}

// Build the candidate list from IsaiDub's dubbed catalog + Moviesda's sitemap,
// then use VyseTV's own title helpers to pick the right film.
async function findFilm(q, cfg) {
  var items = [];
  var dubbedBase = 'https://' + cfg.dubbedDomain;
  for (var p = 1; p <= 2; p++) {
    var u = dubbedBase + '/tamil-dubbed-hollywood-movies/' + (p === 1 ? '' : '?page=' + p);
    var html = await page(u);
    if (!html) continue;
    var doc = parseHtml(html);
    var links = doc.select('a.movie-item[href*="/movie/"]');
    for (var i = 0; i < links.length; i++) {
      var href = links[i].attr('href');
      if (!href || !/-tamil-dubbed-(movie|web-series)/i.test(href)) continue;
      var info = slugInfo(href);
      if (info.title) items.push({ name: info.title, year: info.year, url: absolute(href, u), dubbed: true });
    }
  }
  var xml = await page('https://' + cfg.domain + '/sitemap.xml');
  if (xml) {
    var locs = xml.match(/<loc>\s*https?:\/\/[^<]+\s*<\/loc>/gi) || [];
    for (var j = 0; j < locs.length; j++) {
      var loc = locs[j].replace(/<\/?loc>/gi, '').trim();
      if (!/-(tamil|tamil-dubbed)-movie\/?$/i.test(loc)) continue;
      var inf = slugInfo(loc);
      if (inf.title) items.push({ name: inf.title, year: inf.year, url: loc, dubbed: /-tamil-dubbed-movie/i.test(loc) || cfg.dubbedDomain === cfg.domain });
    }
  }
  // Use VyseTV's bestMatch helper
  if (typeof bestMatch === 'function') {
    return bestMatch(items, q, function (it) { return { title: it.name, year: it.year }; });
  }
  // Fallback
  var want = normTitle ? normTitle(q.title) : String(q.title || '').toLowerCase();
  for (var k = 0; k < items.length; k++) {
    if (normTitle ? normTitle(items[k].name) === want : items[k].name.toLowerCase() === want) return items[k];
  }
  return null;
}

// On an IsaiDub download page: /download/page/ID/ -> dubpage.xyz -> onestream player -> <source src>.
// Returns DIRECT playable URLs (mp4), not wrapper pages.
// The wrapper at download.isaidub.dad has the direct dubshare URL in its 'url' query parameter.
async function isaidubDirectSources(downloadUrl) {
  var id = /\/download\/page\/(\d+)/i.exec(downloadUrl || '');
  var onestream = '';
  if (id) {
    onestream = 'https://dub.onestream.today/stream/video/' + id[1];
  } else {
    var dl = await page(downloadUrl);
    if (!dl) return [];
    var m = /dubpage\.xyz\/download\/view\/(\d+)/i.exec(dl);
    if (!m) return [];
    onestream = 'https://dub.onestream.today/stream/video/' + m[1];
  }
  var player = await page(onestream);
  if (!player) return [];
  var sources = [];
  var pd = parseHtml(player);
  var nodes = pd.select('source[src], video[src]');
  for (var i = 0; i < nodes.length; i++) {
    var src = nodes[i].attr('src');
    if (src && /^https?:\/\//i.test(src) && /\.(?:mp4|mkv|webm)(?:[?&#]|$)/i.test(src)) sources.push(src);
  }
  if (!sources.length) {
    var raw = player.match(/https?:\/\/[^"'\s<>]+\.(?:mp4|mkv|webm)[^"'\s<>]*/gi) || [];
    for (var j = 0; j < raw.length; j++) sources.push(unescapeHtml ? unescapeHtml(raw[j]) : raw[j]);
  }
  // Extract direct dubshare URL from wrapper's 'url' query param instead of following redirect
  var finalSources = [];
  for (var k = 0; k < sources.length; k++) {
    var src = sources[k];
    // Wrapper format: https://download.isaidub.dad/download.php?url=https://s03.dubshare.one/...mp4&stream=1
    var m = /[?&]url=([^&]+)/i.exec(src);
    if (m) {
      var directUrl = decodeURIComponent(m[1]);
      if (/\.(?:mp4|mkv|webm)(?:[?&#]|$)/i.test(directUrl)) {
        finalSources.push(directUrl);
        continue;
      }
    }
    // Fallback: if no 'url' param or extraction failed, use original
    finalSources.push(src);
  }
  return finalSources;
}

// On a Moviesda download page follow its link chain to play.onestream.today.
// Returns DIRECT playable URLs (mp4), not wrapper pages.
async function moviesdaDirectSources(downloadUrl) {
  var url = downloadUrl;
  for (var step = 0; step < 5; step++) {
    var html = await page(url);
    if (!html) return [];
    var d = parseHtml(html);
    var direct = d.selectFirst('source[src], video[src]');
    if (direct && /^https?:\/\//i.test(direct.attr('src')) && /\.(?:mp4|mkv|webm)(?:$|\?)/i.test(direct.attr('src'))) {
      return [direct.attr('src')];
    }
    var next = d.selectFirst('a[href*="play.onestream.today/stream/page/"], a[href*="download.kollydown.xyz/download/page/"], a[href*="view.kollyview.xyz/open/file/"]');
    if (!next) {
      var m = /https?:\/\/(?:play\.onestream\.today\/stream\/page|download\.kollydown\.xyz\/download\/page|view\.kollyview\.xyz\/open\/file)\/\d+/i.exec(html);
      if (!m) return [];
      url = m[0];
    } else {
      url = absolute(next.attr('href'), url);
    }
  }
  return [];
}

async function getStreams(q) {
  if (q.isTv) return [];
  var cfg = await getConfig();
  var film = await findFilm(q, cfg);
  if (!film) return [];

  var startUrl = film.url;
  var isDubbed = film.dubbed || /isai?dub/i.test(startUrl);
  var first = await page(startUrl);
  if (!first) return [];
  var doc = parseHtml(first);

  // Walk nested release/quality folders (up to 4 levels) to collect download pages.
  var seenPages = { __visited: 0 };
  var downloads = [];
  var queue = [{ url: startUrl, label: film.name, depth: 0 }];
  while (queue.length && downloads.length < 8 && seenPages.__visited < 24) {
    var cur = queue.shift();
    if (!cur.url || seenPages[cur.url]) continue;
    seenPages[cur.url] = 1;
    seenPages.__visited++;
    var html = cur.depth === 0 ? first : await page(cur.url);
    if (!html) continue;
    var d = parseHtml(html);
    var all = d.select('a[href]');
    for (var i = 0; i < all.length; i++) {
      var href = absolute(all[i].attr('href'), cur.url);
      if (!href || /\/uploads\/|\.jpg|\.png|#/i.test(href)) continue;
      if (/\/download\/|\/download\.php/i.test(href)) {
        if (!downloads.some(function (x) { return x.url === href; })) {
          downloads.push({ url: href, label: cur.label + ' - ' + (all[i].text() || qualityOf(href)) });
        }
      } else if (cur.depth < 3 && /\/movie\/|-movie\/|-web-series\//i.test(href) &&
                 !seenPages[href] && (href.indexOf(cfg.dubbedDomain) >= 0 || href.indexOf(cfg.domain) >= 0)) {
        queue.push({ url: href, label: cur.label + ' - ' + (all[i].text() || ''), depth: cur.depth + 1 });
      }
    }
  }
  downloads.sort(function (a, b) { return qualityRank(b.label) - qualityRank(a.label); });

  var out = [];
  var seen = {};
  var checked = 0;
  for (var k = 0; k < downloads.length && checked < 8 && out.length < 8; k++) {
    var dl = downloads[k];
    checked++;
    var sources = isDubbed ? await isaidubDirectSources(dl.url) : await moviesdaDirectSources(dl.url);
    for (var s = 0; s < sources.length && out.length < 8; s++) {
      var u = sources[s];
      if (seen[u]) continue;
      seen[u] = 1;
      out.push({
        url: u,
        type: 'mp4',
        quality: qualityOf(dl.label + ' ' + u),
        server: isDubbed ? 'IsaiDub' : 'Moviesda',
        audio: 'Tamil',
        label: dl.label.replace(/isaiDub\.?io?\s*-?\s*/gi, '').replace(/Moviesda\.?Mobi?\s*-?\s*/gi, '').trim()
      });
    }
  }
  console.log('moviesda-isaidub: ' + film.name + ' -> ' + out.length + ' direct streams');
  return out;
}
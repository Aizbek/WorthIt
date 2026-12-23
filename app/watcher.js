// Notices the videos that are played in a tab, including players that sit
// inside frames from other sites, through the DevTools protocol.
const { lookAt, describe } = require('./player');

const KEEP = { referer: 'Referer', origin: 'Origin', 'user-agent': 'User-Agent', cookie: 'Cookie' };
const MIN_FILE_SIZE = 1_000_000; // smaller files are hover previews and the like
const TEXT_LIKE = /^(text\/|application\/octet-stream|application\/json|binary\/)/;

const AD_HOST = /(^|\.)(ads?|adv|advert|adserver|vast|doubleclick|googleads)\d*[.-]/i;
const SHORT = 60; // seconds; next to a list of episodes this can only be an ad

const highest = heights => heights.length ? Math.max(...heights) : null;
const join = (base, url) => { try { return new URL(url, base).href; } catch { return url; } };

// Length, quality, protection and quality variants of a playlist
function parseHls(text, url) {
  const lines = text.split(/\r?\n/).map(l => l.trim());
  const variants = text.includes('#EXT-X-STREAM-INF')
    ? lines.filter(l => l && !l.startsWith('#')).map(l => join(url, l)) : [];
  for (const m of text.matchAll(/#EXT-X-MEDIA:.*?URI="([^"]+)"/g)) variants.push(join(url, m[1]));
  const segments = variants.length ? [] : lines.filter(l => l && !l.startsWith('#')).map(l => join(url, l));
  let length = 0;
  for (const m of text.matchAll(/#EXTINF:([\d.]+)/g)) length += Number(m[1]);
  return {
    variants, segments, length: length || null,
    height: highest([...text.matchAll(/RESOLUTION=\d+x(\d+)/g)].map(m => Number(m[1]))),
    drm: /METHOD=SAMPLE-AES|com\.widevine|com\.apple\.streamingkeydelivery|com\.microsoft\.playready|edef8ba9-79d6/i.test(text),
  };
}

function parseDash(text) {
  const m = text.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/);
  return {
    variants: [], length: m ? (m[1] || 0) * 3600 + (m[2] || 0) * 60 + Number(m[3] || 0) || null : null,
    height: highest([...text.matchAll(/\bheight="(\d+)"/g)].map(x => Number(x[1]))),
    drm: text.includes('<ContentProtection'),
  };
}

class VideoWatcher {
  constructor({ videoPage }) {
    this.videoPage = videoPage;
    this.links = new Map(); // page address -> clean video link or null
    this.items = new Map();
    this.variantOf = new Map(); // variant link -> item id of its main playlist
    this.segmentOf = new Map(); // piece of a video -> item id
    this.heard = new WeakMap(); // tab -> players that had sound, so muting them later is fine
    this.ads = new Set(); // videos that an ad server handed to a player
  }

  watch(wc) {
    const requests = new Map();
    const send = (method, params = {}, session) => wc.debugger.sendCommand(method, params, session || undefined);
    const prepare = async session => {
      // no waitForDebuggerOnStart: in Electron the frame then never starts
      const steps = [['Network.enable'],
        ['Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }]];
      // sent together, in order; not every kind of target has every command
      await Promise.all(steps.map(([m, p]) => send(m, p, session).catch(() => {})));
    };
    const attach = () => {
      if (wc.isDestroyed() || wc.debugger.isAttached()) return;
      try { wc.debugger.attach('1.3'); } catch { return; }
      prepare();
    };
    attach();
    wc.on('did-start-navigation', attach);

    const request = (session, id) => {
      const key = session + '|' + id;
      if (!requests.has(key)) requests.set(key, { headers: {} });
      return requests.get(key);
    };
    const addHeaders = (req, headers) => {
      for (const [k, v] of Object.entries(headers)) if (KEEP[k.toLowerCase()]) req.headers[KEEP[k.toLowerCase()]] = v;
    };
    const handlers = {
      'Target.attachedToTarget': p => prepare(p.sessionId),
      'Target.detachedFromTarget': p => {
        for (const key of requests.keys()) if (key.startsWith(p.sessionId + '|')) requests.delete(key);
      },
      'Network.requestWillBeSent': (p, session) => {
        const req = request(session, p.requestId);
        req.url = p.request.url;
        req.start ||= p.request.url;
        this.touch(this.segmentOf.get(req.url));
        addHeaders(req, p.request.headers);
      },
      'Network.requestWillBeSentExtraInfo': (p, session) => addHeaders(request(session, p.requestId), p.headers),
      'Network.responseReceived': (p, session) => {
        const req = request(session, p.requestId), res = p.response;
        const mime = res.mimeType.toLowerCase();
        req.url = res.url;
        if (!/^https?:/.test(res.url) || res.status >= 400) return;
        const { pathname, hostname } = new URL(res.url);
        if (hostname.endsWith('googlevideo.com')) return;
        const headers = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]));
        const total = (headers['content-range'] || '').split('/')[1] || headers['content-length'] || '';
        const size = /^\d+$/.test(total) ? Number(total) : null;
        if (mime.includes('mpegurl') || /\.m3u8?$/i.test(pathname)) req.check = 'hls';
        else if (mime.includes('dash+xml') || /\.mpd$/i.test(pathname)) req.check = 'dash';
        else if (p.type === 'Media' && (size === null || size >= MIN_FILE_SIZE) && !mime.startsWith('audio/')) {
          this.found(wc, req, 'file', { size });
        } else if (['XHR', 'Fetch'].includes(p.type) && TEXT_LIKE.test(mime) && (size === null || size < 3_000_000)) {
          req.check = 'maybe'; // some players hide the playlist behind another type
        }
      },
      'Network.loadingFinished': async (p, session) => {
        const key = session + '|' + p.requestId, req = requests.get(key);
        requests.delete(key);
        if (!req?.check) return;
        let text;
        try {
          const body = await send('Network.getResponseBody', { requestId: p.requestId }, session);
          text = body.base64Encoded ? Buffer.from(body.body, 'base64').toString('utf8') : body.body;
        } catch {
          if (req.check !== 'maybe') this.found(wc, req, req.check, {});
          return;
        }
        if (/^\uFEFF?\s*#EXTM3U/.test(text)) this.found(wc, req, 'hls', parseHls(text, req.url));
        else if (text.slice(0, 2000).includes('<MPD')) this.found(wc, req, 'dash', parseDash(text));
        else if (/<VAST[\s>]/.test(text)) {
          for (const m of text.matchAll(/<MediaFile[^>]*>\s*(?:<!\[CDATA\[)?\s*(https?:[^\s\]<]+)/g)) this.ads.add(m[1].replaceAll('&amp;', '&'));
        }
      },
      'Network.loadingFailed': (p, session) => requests.delete(session + '|' + p.requestId),
    };
    wc.debugger.on('message', (_, method, params, session) => handlers[method]?.(params, session || ''));

    const check = () => this.page(wc, wc.getURL());
    wc.on('did-navigate', check);
    wc.on('did-navigate-in-page', (_, url, main) => main && check());
    wc.on('page-title-updated', check);
  }

  // Second look at the network level: a frame that asks for its video the
  // moment it opens can be faster than the DevTools connection to it.
  watchSession(session) {
    const sent = new Map();
    session.webRequest.onSendHeaders(d => {
      if (['xhr', 'media'].includes(d.resourceType)) sent.set(d.id, d.requestHeaders);
    });
    session.webRequest.onErrorOccurred(d => sent.delete(d.id));
    session.webRequest.onCompleted(d => {
      const all = sent.get(d.id);
      sent.delete(d.id);
      if (!all || d.statusCode >= 400 || !d.webContents) return;
      const { pathname, hostname } = new URL(d.url);
      const header = name => Object.entries(d.responseHeaders || {}).find(([k]) => k.toLowerCase() === name)?.[1][0] || '';
      const mime = header('content-type').toLowerCase();
      const size = Number(header('content-range').split('/')[1] || header('content-length')) || null;
      const kind = mime.includes('mpegurl') || /\.m3u8?$/i.test(pathname) ? 'hls'
        : mime.includes('dash+xml') || /\.mpd$/i.test(pathname) ? 'dash'
          : d.resourceType === 'media' && !mime.startsWith('audio/') && (!size || size >= MIN_FILE_SIZE) ? 'file' : null;
      if (!kind || hostname.endsWith('googlevideo.com')) return;
      setTimeout(() => {
        if (this.items.has(d.url) || this.variantOf.has(d.url) || d.webContents.isDestroyed()) return;
        const headers = d.referrer ? { Referer: d.referrer } : {};
        for (const [k, v] of Object.entries(all)) if (KEEP[k.toLowerCase()]) headers[KEEP[k.toLowerCase()]] = v;
        this.found(d.webContents, { url: d.url, headers }, kind, { size: kind === 'file' ? size : null });
      }, 1500);
    });
  }

  async link(url) {
    if (!/^https?:/.test(url)) return null;
    if (this.links.size > 500) this.links.clear();
    if (!this.links.has(url)) this.links.set(url, this.videoPage(url));
    return this.links.get(url);
  }

  // A page that yt-dlp knows as a single video, such as YouTube
  async page(wc, url) {
    const link = await this.link(url);
    if (!link || wc.isDestroyed()) return;
    const name = wc.getTitle().replace(/^\(\d+\) | - YouTube$/g, '');
    this.put('page:' + link, { url: link, kind: 'page', name, ...this.where(wc), headers: {}, length: null, size: null, height: null, drm: false });
  }

  // The site's own download button
  file(wc, url, size) {
    this.found(wc, { url, headers: { 'User-Agent': wc.getUserAgent(), Referer: wc.getURL() } }, 'file', { size });
    this.items.get(url).asked = true;
  }

  where(wc) {
    return wc.isDestroyed() ? { tab: 0, page: '' } : { tab: wc.id, page: wc.getURL() };
  }

  // The video was asked for just now, so it is the one in the player
  touch(id) {
    const item = this.items.get(id);
    if (item) item.active = performance.now();
  }

  isAd(item) {
    return this.ads.has(item.url) || this.ads.has(item.start) || AD_HOST.test(new URL(item.url).hostname);
  }

  // The video that is being watched in a tab, or null
  async playing(wc) {
    if (!this.heard.has(wc)) this.heard.set(wc, new Set());
    const { players, watched } = await lookAt(wc, this.heard.get(wc));
    if (wc.isDestroyed()) return null;
    const link = await this.link(wc.getURL());
    if (link && !this.items.has('page:' + link)) await this.page(wc, wc.getURL());
    if (wc.isDestroyed()) return null;
    if (link) return { ...this.items.get('page:' + link), length: watched?.length > 0 ? watched.length : null };

    const videos = [...this.items.values()].filter(i => i.tab === wc.id && !['page', 'embed'].includes(i.kind) && !this.isAd(i))
      .sort((a, b) => b.active - a.active);
    const fits = (item, player) => item.length && Math.abs(item.length - player.length) <= Math.max(3, item.length / 100);
    for (const p of players) { // remember what plays beside the main player
      if (p.started && p.silent && p !== watched) for (const i of videos) if (fits(i, p) && !(watched && fits(i, watched))) i.beside = true;
    }
    let item;
    const embedded = watched && watched.frame !== wc.mainFrame && await this.link(watched.url);
    if (wc.isDestroyed()) return null;
    if (embedded) { // a known site's player inside this page
      const id = 'embed:' + embedded;
      if (!this.items.has(id)) {
        this.put(id, { url: embedded, kind: 'embed', ...this.where(wc), headers: { Referer: wc.getURL() }, length: null, size: null, height: null, drm: false });
      }
      item = this.items.get(id);
    } else if (watched) {
      item = /^http/.test(watched.src) ? videos.find(i => i.url === watched.src || i.start === watched.src) : null;
      item ||= videos.find(i => fits(i, watched));
      item ||= videos.find(i => !i.length && i.kind !== 'file');
    }
    // a length that does not match, or a player that can't be looked into: whatever is loading right now
    if (!item && (watched?.length > SHORT || watched?.length < 0 || !players.length)) {
      item = videos.find(i => performance.now() - i.active < 15000 && i.kind !== 'file' && !i.beside && !players.some(p => fits(i, p)));
    }
    if (!item) return null;

    // Named once, when it starts: by the time of the click the page may already show the next episode
    if (!item.episode && (item.looks = (item.looks || 0) + 1) <= 10) {
      const about = await describe(wc, watched);
      item = Object.assign(this.items.get(item.id) || item, about);
    }
    if (!embedded && item.episode && watched?.length > 0 && watched.length < SHORT) return null;
    return {
      ...item, length: item.length || (watched?.length > 0 ? watched.length : null),
      height: item.height || watched?.quality || null,
    };
  }

  // Everything the list should show for a tab
  async list(wc) {
    const now = await this.playing(wc);
    const asked = [...this.items.values()].filter(i => i.asked && i.tab === wc.id && i.id !== now?.id)
      .map(i => ({ ...i, name: decodeURIComponent(new URL(i.url).pathname.split('/').pop()).replace(/\.\w+$/, '') || 'Video' }));
    return [...(now ? [now] : []), ...asked].map(({ headers, ...shown }) => shown);
  }

  found(wc, req, kind, info) {
    for (const s of info.segments || []) this.segmentOf.set(s, this.variantOf.get(req.url) || req.url);
    const parent = this.items.get(this.variantOf.get(req.url));
    if (parent) { // one quality of a video that is already listed
      if (info.length && !parent.length) this.put(parent.id, { length: info.length });
      this.touch(parent.id);
      return;
    }
    let length = info.length || null;
    for (const v of info.variants || []) {
      this.variantOf.set(v, req.url);
      const listed = this.items.get(v);
      if (listed && v !== req.url) {
        length ||= listed.length;
        this.items.delete(v);
        for (const [s, id] of this.segmentOf) if (id === v) this.segmentOf.set(s, req.url);
      }
    }
    this.put(req.url, {
      url: req.url, start: req.start || req.url, kind, ...this.where(wc), headers: { ...req.headers },
      length, size: info.size || null, height: info.height || null, drm: !!info.drm,
    });
    this.touch(req.url);
  }

  put(id, fields) {
    this.items.set(id, { ...this.items.get(id), id, ...fields });
  }
}

module.exports = { VideoWatcher };

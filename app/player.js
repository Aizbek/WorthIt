// Looks at the page itself: which player is being watched, and what is it called?

// Runs in every frame. Lists its video players.
// Kept out of the page's sight: nothing here changes the page.
function listPlayers() {
  const all = [...document.querySelectorAll('video')];
  if (!all.length) {
    for (const el of document.querySelectorAll('*')) if (el.shadowRoot) all.push(...el.shadowRoot.querySelectorAll('video'));
  }
  return all.map(v => {
    const box = v.getBoundingClientRect();
    return {
      x: box.x, y: box.y,
      width: Math.min(box.width, innerWidth), height: Math.min(box.height, innerHeight),
      view: innerWidth * innerHeight,
      length: v.duration === Infinity ? -1 : v.duration || 0,
      started: v.currentTime > 0 || !v.paused, running: !v.paused,
      silent: v.muted || v.volume === 0, loop: v.loop,
      quality: v.videoHeight, src: v.currentSrc,
      hidden: getComputedStyle(v).visibility === 'hidden',
    };
  });
}

// Runs in the page. The size of the biggest player or frame, also when nothing plays in it yet.
const biggestBox = () => Math.max(0, ...[...document.querySelectorAll('iframe, video')].map(el => {
  const box = el.getBoundingClientRect(), style = getComputedStyle(el);
  return style.visibility === 'hidden' || style.opacity === '0' ? 0 : Math.min(box.width, innerWidth) * Math.min(box.height, innerHeight);
}));

// Runs in the page and in the player's frame. Finds the chosen episode in a list of numbers.
function findEpisode() {
  const number = /^\s*(?:episode|ep\.?|e|серия|эпизод|эп\.?|серія|qism)?\s*#?\s*(\d{1,4})\s*(?:[-–]?\s*(?:episode|ep\.?|серия|эпизод|эп\.?|серія|qism))?\s*$/i;
  const worded = /episode|\bep\b|серия|эпизод|эп\.|серія|qism/i;
  const paging = /pag(e|er|es|ing|ination)\b|comment|calendar|rating/i;
  const chosen = /(^|[\s_-])(active|current|selected|playing|now|on)($|[\s_-])/i;

  for (const select of document.querySelectorAll('select')) {
    const matches = [...select.options].filter(o => number.test(o.text));
    const text = select.selectedOptions[0]?.text || '';
    if (matches.length > 1 && number.test(text) && (worded.test(text) || /ep|ser/i.test(select.name + select.id + select.className))) {
      return Number(text.match(number)[1]);
    }
  }

  const groups = new Map(); // list element -> [entry, number]
  for (const leaf of document.querySelectorAll('a, button, li, div, span, b, label')) {
    if (leaf.children.length || !number.test(leaf.textContent) || !leaf.getClientRects().length) continue;
    let entry = leaf; // climb to the element that has the other numbers next to it
    for (let i = 0; i < 3 && entry.parentElement; i++, entry = entry.parentElement) {
      const same = [...entry.parentElement.children].filter(c => number.test(c.textContent));
      if (same.length > 1) {
        if (!groups.has(entry.parentElement)) groups.set(entry.parentElement, same);
        break;
      }
    }
  }
  const pick = entries => {
    const only = test => { const hit = entries.filter(test); return hit.length === 1 ? hit[0] : null; };
    const parts = e => [e, ...e.querySelectorAll('*')];
    const marked = only(e => parts(e).some(p => ['true', 'page', 'step'].includes(p.getAttribute('aria-current'))
        || p.getAttribute('aria-selected') === 'true' || p.getAttribute('aria-pressed') === 'true'))
      || only(e => parts(e).some(p => chosen.test(p.getAttribute('class') || '')));
    if (marked) return marked;
    if (entries.length < 3) return null;
    // By colour: episodes that were watched before can look different too, the chosen one stands out most
    const rgb = text => { const [r, g, b, a = 1] = (text.match(/[\d.]+/g) || [0, 0, 0, 0]).map(Number); return [r * a, g * a, b * a]; };
    const looks = entries.map(e => rgb(parts(e).map(p => getComputedStyle(p).backgroundColor)
      .find(c => !/^rgba\(.*, 0\)$/.test(c)) || 'rgba(0, 0, 0, 0)'));
    const count = l => looks.filter(o => o.join() === l.join()).length;
    const usual = looks.reduce((best, l) => count(l) > count(best) ? l : best);
    if (count(usual) < 2) return null;
    const far = looks.map((l, i) => ({ entry: entries[i], by: Math.hypot(...l.map((v, k) => v - usual[k])) })).sort((a, b) => b.by - a.by);
    return far[0].by > 20 && far[0].by > far[1].by * 1.25 ? far[0].entry : null;
  };
  const lists = [...groups].filter(([list, entries]) => {
    for (let el = list, i = 0; el && i < 4; el = el.parentElement, i++) if (paging.test(el.className + ' ' + el.id)) return false;
    return !entries.some(e => /[?&/]page[=/]/i.test((e.closest('a') || e.querySelector('a'))?.href || ''));
  }).sort((a, b) => b[1].length - a[1].length);
  for (const [, entries] of lists) {
    const entry = pick(entries);
    if (entry) return Number(entry.textContent.match(number)[1]);
  }
  return null;
}

const findHeading = () => [...document.querySelectorAll('h1')].map(h => h.innerText.trim().split('\n')[0])
  .find(t => t.length > 1 && t.length < 150 && document.title.includes(t)) || '';

// Runs one of the functions above in a frame; undefined if the frame does not answer
async function ask(frame, fn) {
  try {
    return await Promise.race([
      frame.executeJavaScript(`(${fn})()`),
      new Promise(resolve => setTimeout(resolve, 900)),
    ]);
  } catch { return undefined; } // the frame went away
}

const FILLER = /(^|\s)(watch|online|free|stream(ing)?|download|смотреть|онлайн|бесплатно|скачать)(\s|$)/i;
const HAS_EPISODE = /(episode|\bep\.?|серия|эпизод|серія|qism|s\d+\s?e)\s*#?\d+|\d+\s*[-–]?\s*(серия|эпизод|серія|qism|episode)/i;

// "Fool Night — watch anime online free on Site" -> "Fool Night"
function showName(title, heading) {
  if (heading) return heading;
  const parts = title.split(/\s+[|—–•·-]\s+/).filter(Boolean);
  const kept = parts.filter(p => !FILLER.test(p));
  if (kept.length && kept[0] === parts[0]) return kept.join(' - ');
  return (parts[0] || title).replace(/^(watch|смотреть)\s+/i, '').replace(/\s+(online|free|онлайн|бесплатно)(\s.*)?$/i, '');
}

function videoName(title, heading, episode) {
  const name = showName(title, heading);
  if (!episode || HAS_EPISODE.test(name)) return name;
  return `${name} - Episode ${episode}`;
}

// Every player in the tab, and the one that is being watched
async function lookAt(wc, heard) {
  const frames = wc.mainFrame.framesInSubtree;
  const [biggest, ...answers] = await Promise.all([ask(wc.mainFrame, biggestBox), ...frames.map(f => ask(f, listPlayers))]);
  const players = [];
  frames.forEach((frame, i) => {
    let url = '';
    try { url = frame.url; } catch { return; }
    for (const p of answers[i] || []) players.push({ ...p, frame, url });
  });
  const area = p => p.width * p.height;
  // a 4:3 video leaves black bars, so in a frame the whole frame is its size
  const room = p => p.frame !== wc.mainFrame && area(p) >= 0.4 * p.view ? p.view : area(p);
  for (const p of players) if (p.running && !p.silent && p.src) heard.add(p.src);
  const good = players.filter(p => p.started && p.length && !p.hidden && p.width >= 200 && p.height >= 100
    // ads beside the player start by themselves, without sound; a silent video counts only as the main thing on the page
    && (heard.has(p.src) || (!p.silent && p.running) || (!p.loop && p.width >= 400 && room(p) >= 0.9 * (biggest || 0))));
  const first = good.sort((a, b) => (b.running && !b.silent) - (a.running && !a.silent) || area(b) - area(a))[0];
  if (!first) return { players, watched: null };
  // an ad can cover the episode in the same player: the longer one is the episode
  const watched = good.filter(p => p.frame === first.frame && Math.abs(p.x - first.x) < 20 && Math.abs(p.y - first.y) < 20
    && area(p) > 0.8 * area(first)).sort((a, b) => b.length - a.length)[0];
  return { players, watched };
}

async function describe(wc, player) {
  const heading = await ask(wc.mainFrame, findHeading);
  let episode = player && player.frame !== wc.mainFrame ? await ask(player.frame, findEpisode) : null;
  episode ??= await ask(wc.mainFrame, findEpisode);
  episode = Number.isInteger(episode) ? episode : null;
  return { name: videoName(wc.getTitle(), heading || '', episode), episode };
}

module.exports = { lookAt, describe, videoName, findEpisode };

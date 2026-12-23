const $ = id => document.getElementById(id);
const act = window.app.do;
const make = (tag, className, text) => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

// ---- browser part ----
new ResizeObserver(() => {
  const r = $('page').getBoundingClientRect();
  act('area', { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) });
}).observe($('page'));

$('nav').onsubmit = e => { e.preventDefault(); act('go', $('address').value); $('address').blur(); };
$('address').onfocus = () => $('address').select();
for (const id of ['back', 'forward', 'reload', 'folder']) $(id).onclick = () => act(id);

window.app.on('tabs', state => {
  if (document.activeElement !== $('address')) $('address').value = state.url;
  $('back').disabled = !state.back;
  $('forward').disabled = !state.forward;
  showPlace(state.library);
  const home = make('div', state.library ? 'tab home current' : 'tab home'), books = make('button', 'name', 'Library');
  books.onclick = () => { stopWatching(); act('library'); };
  home.append(books);
  const add = make('button', '', '+');
  add.title = add.ariaLabel = 'New tab';
  add.onclick = () => act('newTab');
  $('tabs').replaceChildren(home, ...state.tabs.map(t => {
    const tab = make('div', t.current ? 'tab current' : 'tab');
    const name = make('button', 'name', t.title), close = make('button', 'close', '×');
    name.title = t.title;
    name.onclick = () => act('selectTab', t.id);
    close.title = close.ariaLabel = 'Close tab';
    close.onclick = () => act('closeTab', t.id);
    tab.append(name, close);
    return tab;
  }), add);
});

// ---- library ----
let inLibrary = false;
function showPlace(library) {
  if (inLibrary && !library) $('player').pause();
  inLibrary = library;
  const watching = !!$('player').getAttribute('src');
  $('library').hidden = !library || watching;
  $('watching').hidden = !library || !watching;
}

function stopWatching() {
  $('player').removeAttribute('src');
  $('player').load();
  showPlace(inLibrary);
}
$('leave').onclick = stopWatching;

// Pictures and lengths come from the videos themselves, once they scroll into view
const seen = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting) continue;
    seen.unobserve(target);
    target.src = target.dataset.url;
  }
}, { root: $('library'), rootMargin: '300px' });

const films = new Map(); // file -> its card
let library = [], grouped = localStorage.getItem('grouped') === 'yes';

// "Show Season 2 - Episode 5" belongs to "Show"; videos that are not episodes have no show
function showName(name) {
  const show = name.match(/^(.+?)\s+-\s+Episode\s+\d/i)?.[1];
  return show?.replace(/[\s:,.-]*\b(season\s+\d+|\d+(st|nd|rd|th)\s+season)$/i, '') || show;
}

function fillShelf() {
  $('group').hidden = !library.length;
  $('group').textContent = grouped ? 'Show all together' : 'Group by name';
  const card = film => films.get(film.file);
  if (!grouped) return $('shelf').replaceChildren(...library.map(card));
  const shows = new Map(), others = [];
  for (const film of library) {
    const show = showName(film.name), key = show?.toLowerCase();
    if (!show) others.push(film);
    else if (shows.has(key)) shows.get(key).films.push(film);
    else shows.set(key, { show, films: [film] });
  }
  const groups = [...shows.values()];
  if (others.length) groups.push({ show: 'Other videos', films: others });
  $('shelf').replaceChildren(...groups.flatMap(g => [make('h3', '', g.show), ...g.films.map(card)]));
}
$('group').onclick = () => {
  grouped = !grouped;
  localStorage.setItem('grouped', grouped ? 'yes' : 'no');
  fillShelf();
};

window.app.on('library', list => {
  for (const [file, card] of films) if (!list.some(f => f.file === file)) { card.remove(); films.delete(file); }
  $('bare').hidden = list.length > 0;
  for (const film of list) {
    if (!films.has(film.file)) films.set(film.file, filmCard(film));
  }
  library = list;
  fillShelf();
});

function filmCard(film) {
  const card = make('div', 'film'), watch = make('button', 'watch'), picture = make('video');
  const under = make('div', 'under'), text = make('div'), length = make('div', 'info'), remove = make('button', '', 'Delete');
  picture.muted = true;
  picture.preload = 'metadata';
  picture.dataset.url = film.url;
  picture.onloadedmetadata = () => {
    length.textContent = clock(picture.duration);
    picture.currentTime = Math.min(60, picture.duration / 3);
  };
  watch.ariaLabel = `Watch ${film.name}`;
  watch.onclick = () => {
    $('film').textContent = film.name;
    $('player').src = film.url;
    showPlace(true);
    $('player').play().catch(() => {});
    $('player').focus();
  };
  remove.onclick = () => act('removeVideo', film.file);
  watch.append(picture);
  text.append(make('div', '', film.name), length);
  under.append(text, remove);
  card.append(watch, under);
  seen.observe(picture);
  return card;
}

// Laptop or library, remembered for next time
for (const choice of document.querySelectorAll('#place input')) {
  choice.checked = choice.value === (localStorage.getItem('place') || 'laptop');
  choice.onchange = () => localStorage.setItem('place', choice.value);
}
const place = () => document.querySelector('#place input:checked').value;

// ---- lists ----
const rows = new Map();
function row(list, key, title, info, button, top) {
  let el = rows.get(key);
  if (!el) {
    el = make('div', 'row');
    rows.set(key, el);
    if (top) $(list).prepend(el); else $(list).append(el);
    $(list).scrollTop = top ? 0 : $(list).scrollHeight; // only the list may scroll, never the whole window
  }
  const signature = JSON.stringify([title, button?.text]);
  if (el.dataset.signature !== signature) { // keep the button in place while only the progress changes
    el.dataset.signature = signature;
    const text = make('div');
    text.append(make('div', 'title', title), make('div', 'info'));
    text.firstChild.title = title;
    el.replaceChildren(text);
    if (button) {
      const b = make('button', button.main ? 'main' : '', button.text);
      b.onclick = () => el.press();
      el.append(b);
    }
  }
  el.press = button?.press;
  el.querySelector('.info').textContent = info;
}

const clock = seconds => {
  const s = Math.round(seconds), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  const two = n => String(n).padStart(2, '0');
  return h ? `${h}:${two(m)}:${two(s % 60)}` : `${m}:${two(s % 60)}`;
};

let videos = [];
window.app.on('videos', list => {
  for (const old of videos) if (!list.some(v => v.id === old.id)) { rows.get('v' + old.id)?.remove(); rows.delete('v' + old.id); }
  videos = list;
  list.forEach(showVideo);
});

function showVideo(item) {
  const info = [
    item.length ? clock(item.length) : item.size ? `${Math.round(item.size / 1e6)} MB` : '',
    item.drm ? "Protected (DRM), can't be downloaded" : item.height ? `${item.height}p` : '',
    item.kind === 'page' ? new URL(item.url).host.replace(/^www\./, '') : '',
  ].filter(Boolean).join('  ·  ');
  row('videos', 'v' + item.id, item.name || item.page, info,
    item.drm ? null : { text: 'Download', main: true, press: () => save(item) }, true);
}

window.app.on('job', job => {
  const button = ['checking', 'queued', 'downloading'].includes(job.state) ? { text: 'Cancel', press: () => act('cancel', job.id) }
    : ['failed', 'cancelled'].includes(job.state) ? { text: 'Try again', press: () => act('retry', job.id) } : null;
  row('queue', 'j' + job.id, job.name, job.state === 'done' ? `Done  ·  ${job.place === 'library' ? 'Library' : 'Laptop'}` : job.text, button, false);
});

// ---- saving ----
$('paste').onsubmit = e => {
  e.preventDefault();
  const url = $('link').value.trim();
  if (url) act('link', { url, place: place() });
  $('link').value = '';
};

const lastName = new Map(); // page link -> name used last time
let naming = null;

// Same page as last time: keep the name that was typed, with this episode's number
function suggest(item) {
  const m = lastName.get(item.page)?.match(/^(.*?)(\d+)$/);
  return m ? m[1] + String(item.episode || Number(m[2]) + 1).padStart(m[2].length, '0') : item.name || 'Video';
}

function save(item) {
  if (item.kind === 'page') return act('save', { id: item.id, place: place() });
  naming = item;
  $('question').textContent = `Save this video${item.length ? ` (${clock(item.length)})` : ''} as:`;
  $('name').value = suggest(item);
  $('naming').showModal();
  $('name').select();
}
$('no').onclick = () => $('naming').close();
$('naming').querySelector('form').onsubmit = () => {
  const name = $('name').value.trim();
  if (!name) return;
  lastName.set(naming.page, name);
  act('save', { id: naming.id, name, place: place() });
};

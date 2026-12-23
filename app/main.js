// WorthIt: a browser and a download queue in one window.
const { app, BrowserWindow, WebContentsView, Menu, dialog, ipcMain, net, shell } = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { pathToFileURL } = require('url');
const { VideoWatcher } = require('./watcher');

const START = 'https://www.google.com/';
const ENGINE = app.isPackaged ? path.join(process.resourcesPath, 'engine') : path.join(__dirname, '..', 'engine');

// Chrome otherwise delays videos while another window covers this one
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.setAppUserModelId('VideoDownloader'); // the app's first name; changing it would break updates

// Before it was called WorthIt, the app kept its library in this folder. Keep using it where it exists.
const before = path.join(app.getPath('appData'), 'Video Downloader');
if (!app.commandLine.hasSwitch('user-data-dir') && fs.existsSync(before)) app.setPath('userData', before);

let win, engine, quitting = false;

// After a graphics driver failure videos stay frozen; drawn without the graphics card they play on.
app.disableHardwareAcceleration();

let tabs = [], current = null, nextTab = 1, area = null, fullscreen = false, inLibrary = false;
const jobs = new Map();
const answers = new Map();
let nextAsk = 1;

const toUi = (channel, data) => win && !win.isDestroyed() && win.webContents.send(channel, data);
const isWeb = url => /^https?:\/\//i.test(url);

// ---- where videos are kept ----
const laptopFolder = () => path.join(app.getPath('downloads'), 'Videos');
const libraryFolder = () => path.join(app.getPath('userData'), 'Library');

function libraryFiles() {
  try { return fs.readdirSync(libraryFolder()).filter(f => /\.(mp4|mkv|webm)$/i.test(f)); } catch { return []; }
}

function showLibrary() {
  const order = new Intl.Collator(undefined, { numeric: true }).compare; // Episode 2 before Episode 10
  toUi('library', libraryFiles().sort(order).map(file => ({
    file, name: path.parse(file).name, url: pathToFileURL(path.join(libraryFolder(), file)).href,
  })));
}

// ---- the download engine (yt-dlp) ----
function startEngine() {
  engine = spawn(path.join(ENGINE, 'python', 'python.exe'), ['-I', '-B', '-X', 'utf8', path.join(ENGINE, 'engine.py'),
    laptopFolder(), libraryFolder(), path.join(app.getPath('userData'), 'engine'), path.join(ENGINE, 'bin'), process.execPath],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  engine.stdin.on('error', () => {});
  readline.createInterface({ input: engine.stdout }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.job) {
      jobs.set(msg.job.id, msg.job);
      toUi('job', msg.job);
      if (msg.job.state === 'done' && msg.job.place === 'library') showLibrary();
    } else if (msg.answer) {
      answers.get(msg.answer)?.(msg.link);
      answers.delete(msg.answer);
    }
  });
  const stopped = () => {
    if (quitting) return;
    quitting = true;
    dialog.showErrorBox('WorthIt', 'The downloader stopped working. Please open the app again.');
    app.quit();
  };
  engine.on('error', stopped);
  engine.on('exit', stopped);
}

const tell = msg => engine.stdin.write(JSON.stringify(msg) + '\n');

// The clean link if yt-dlp knows this page as a single video, else null
const videoPage = url => new Promise(resolve => {
  const ask = nextAsk++;
  answers.set(ask, resolve);
  tell({ do: 'page', ask, url });
});

const watcher = new VideoWatcher({ videoPage });

// The list shows only what is being watched, one video for each tab
let shown = '';
async function lookAround() {
  await Promise.all(tabs.map(async tab => {
    const list = await watcher.list(tab.view.webContents).catch(() => []);
    // a busy page may miss one look; only believe an empty answer the second time
    tab.missed = list.length ? 0 : (tab.missed || 0) + 1;
    if (list.length || tab.missed > 1) tab.videos = list;
  }));
  const videos = tabs.flatMap(t => t.videos || []);
  const now = JSON.stringify(videos.map(v => [v.id, v.name, v.length && Math.round(v.length), v.height, v.drm]));
  if (now !== shown) {
    shown = now;
    toUi('videos', videos);
  }
  if (!quitting) setTimeout(lookAround, 1000);
}

// ---- tabs ----
function showTabs() {
  const wc = current?.view.webContents;
  toUi('tabs', {
    tabs: tabs.map(t => ({ id: t.id, title: t.view.webContents.getTitle() || 'New tab', current: t === current && !inLibrary })),
    library: inLibrary,
    url: wc?.getURL() ?? '',
    back: !!wc?.navigationHistory.canGoBack(),
    forward: !!wc?.navigationHistory.canGoForward(),
    loading: !!wc?.isLoading(),
  });
}

function place() {
  if (!current) return;
  const [width, height] = win.getContentSize();
  if (fullscreen) current.view.setBounds({ x: 0, y: 0, width, height });
  else if (area) current.view.setBounds(area);
}

function openTab(url, front = true) {
  const view = new WebContentsView({ webPreferences: { partition: 'persist:web', backgroundThrottling: false } });
  const wc = view.webContents;
  const tab = { id: nextTab++, view };
  tabs.push(tab);
  wc.setUserAgent(wc.getUserAgent().replace(/ (Electron|WorthIt)\/\S+/gi, ''));
  watcher.watch(wc);
  wc.setWindowOpenHandler(({ url: target, disposition }) => {
    if (isWeb(target)) openTab(target, disposition !== 'background-tab' && !inLibrary);
    return { action: 'deny' };
  });
  wc.on('will-navigate', e => { if (!isWeb(e.url)) e.preventDefault(); });
  for (const event of ['did-navigate', 'did-navigate-in-page', 'page-title-updated',
    'did-start-loading', 'did-stop-loading']) wc.on(event, showTabs);
  wc.on('did-fail-load', (_, code, text, failed, main) => { // no internet: the library still works
    if (main && failed === START && [-7, -21, -105, -106, -109, -118, -137].includes(code)) actions.library();
  });
  wc.on('enter-html-full-screen', () => { fullscreen = true; win.setFullScreen(true); place(); });
  wc.on('leave-html-full-screen', () => { fullscreen = false; win.setFullScreen(false); place(); });
  wc.on('context-menu', (_, p) => contextMenu(wc, p));
  view.setVisible(false);
  win.contentView.addChildView(view);
  if (front || (!current && !inLibrary)) selectTab(tab.id);
  wc.loadURL(url).catch(() => {}); // the page itself shows what went wrong
  showTabs();
}

function selectTab(id) {
  const tab = tabs.find(t => t.id === id);
  if (!tab) return;
  current?.view.setVisible(false);
  current = tab;
  inLibrary = false;
  place();
  tab.view.setVisible(true);
  tab.view.webContents.focus();
  showTabs();
}

function closeTab(id) {
  const i = tabs.findIndex(t => t.id === id);
  if (i < 0) return;
  const [tab] = tabs.splice(i, 1);
  win.contentView.removeChildView(tab.view);
  tab.view.webContents.close();
  if (tab === current && inLibrary) {
    current = tabs[Math.min(i, tabs.length - 1)] || null; // stay in the library
  } else if (tab === current) {
    current = null;
    if (fullscreen) { fullscreen = false; win.setFullScreen(false); }
    if (tabs.length) selectTab(tabs[Math.min(i, tabs.length - 1)].id);
    else openTab(START);
  }
  showTabs();
}

function address(text) {
  text = text.trim();
  if (isWeb(text)) return text;
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(text)) return 'http://' + text;
  if (/^[^\s/]+\.[^\s/.]{2,}(\/\S*)?$/.test(text)) return 'https://' + text;
  return 'https://www.google.com/search?q=' + encodeURIComponent(text);
}

function contextMenu(wc, p) {
  const items = [];
  if (isWeb(p.linkURL)) items.push({ label: 'Open link in new tab', click: () => openTab(p.linkURL, false) });
  if (p.isEditable) items.push({ role: 'cut', label: 'Cut' }, { role: 'copy', label: 'Copy' }, { role: 'paste', label: 'Paste' });
  else if (p.selectionText) items.push({ role: 'copy', label: 'Copy' });
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

// ---- messages from the app's own page ----
const actions = {
  area: r => { area = r; place(); },
  library: () => {
    inLibrary = true;
    current?.view.setVisible(false);
    win.webContents.focus();
    showLibrary();
    showTabs();
  },
  removeVideo: file => {
    if (!libraryFiles().includes(file)) return;
    const answer = dialog.showMessageBoxSync(win, {
      type: 'question', title: 'WorthIt', buttons: ['Delete', 'Keep'], defaultId: 1, cancelId: 1,
      message: `Delete "${path.parse(file).name}" from the library?`, detail: 'It goes to the Recycle Bin.',
    });
    if (answer === 0) shell.trashItem(path.join(libraryFolder(), file)).catch(() => {}).then(showLibrary);
  },
  go: text => {
    if (!text.trim()) return;
    if (!current) return openTab(address(text));
    if (inLibrary) selectTab(current.id);
    current.view.webContents.loadURL(address(text)).catch(() => {});
  },
  back: () => current?.view.webContents.navigationHistory.goBack(),
  forward: () => current?.view.webContents.navigationHistory.goForward(),
  reload: () => current?.view.webContents.reload(),
  newTab: () => openTab(START),
  selectTab, closeTab,
  link: ({ url, place: to }) => tell({ do: 'link', url, place: to }),
  save: ({ id, name, place: to }) => {
    const item = watcher.items.get(id);
    if (!item) return;
    if (item.kind === 'page') tell({ do: 'link', url: item.url, place: to });
    else tell({ do: 'stream', url: item.url, name, headers: item.headers, place: to });
  },
  cancel: id => tell({ do: 'cancel', id }),
  retry: id => tell({ do: 'retry', id }),
  folder: () => {
    fs.mkdirSync(laptopFolder(), { recursive: true });
    shell.openPath(laptopFolder());
  },
};
ipcMain.on('do', (event, name, data) => {
  if (event.sender === win?.webContents && Object.hasOwn(actions, name)) actions[name](data);
});

// ---- start and finish ----
function start() {
  Menu.setApplicationMenu(null);
  const { session } = require('electron');
  const web = session.fromPartition('persist:web');
  const allowed = ['fullscreen', 'pointerLock', 'clipboard-sanitized-write'];
  web.setPermissionRequestHandler((_, permission, done) => done(allowed.includes(permission)));
  web.setPermissionCheckHandler((_, permission) => allowed.includes(permission));
  web.on('will-download', (event, item, wc) => { // sites' own download buttons go to the list
    event.preventDefault();
    if (item.getMimeType().startsWith('video/') || /\.(mp4|mkv|webm)$/i.test(item.getFilename())) {
      watcher.file(wc, item.getURL(), item.getTotalBytes());
    }
  });

  watcher.watchSession(web);

  win = new BrowserWindow({
    width: 1360, height: 820, minWidth: 900, minHeight: 560, title: 'WorthIt',
    backgroundColor: '#f6f7f9', icon: path.join(__dirname, 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js') },
  });
  win.webContents.on('context-menu', (_, p) => contextMenu(win.webContents, p));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile('ui.html').then(() => {
    openTab(START);
    if (!net.isOnline()) actions.library(); // without internet there is still something to watch
    lookAround();
  });
  win.on('resize', place);
  win.on('close', event => {
    const n = [...jobs.values()].filter(j => ['checking', 'queued', 'downloading'].includes(j.state)).length;
    if (n && !quitting && dialog.showMessageBoxSync(win, {
      type: 'question', title: 'WorthIt', buttons: ['Close', 'Keep downloading'], defaultId: 1, cancelId: 1,
      message: `${n} download${n > 1 ? 's are' : ' is'} not finished. Close anyway?`,
    }) === 1) return event.preventDefault();
    quitting = true;
  });
  win.on('closed', () => { win = null; app.quit(); });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.on('will-quit', () => { quitting = true; engine?.stdin.end(); });
  // Before the app opens its own processes: started alongside them, the engine would hold on
  // to their connections, and a failed graphics process would freeze the app for good.
  startEngine();
  app.whenReady().then(start);
}

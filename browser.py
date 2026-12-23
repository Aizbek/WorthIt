"""Opens a Chrome window and notices the videos that are played in it.

Chrome is started with its own profile and watched through the DevTools
protocol, including players that sit inside frames from other sites.
"""
import asyncio
import itertools
import re
import subprocess
import threading
from pathlib import Path
from urllib.parse import parse_qs, urljoin, urlsplit

import websockets

BROWSERS = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    str(Path.home() / r"AppData\Local\Google\Chrome\Application\chrome.exe"),
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
]
KEEP_HEADERS = {"referer": "Referer", "origin": "Origin",
                "user-agent": "User-Agent", "cookie": "Cookie"}
MIN_FILE_SIZE = 1_000_000  # smaller files are hover previews and the like
TEXT_LIKE = ("text/", "application/octet-stream", "application/json", "binary/")


def parse_hls(text, url):
    """Return length, quality, protection and quality variants of a playlist."""
    variants = [urljoin(url, line.strip()) for line in text.splitlines()
                if line.strip() and not line.startswith("#")] \
        if "#EXT-X-STREAM-INF" in text else []
    variants += [urljoin(url, u) for u in re.findall(r'#EXT-X-MEDIA:.*?URI="([^"]+)"', text)]
    heights = [int(h) for h in re.findall(r"RESOLUTION=\d+x(\d+)", text)]
    length = sum(float(x) for x in re.findall(r"#EXTINF:([\d.]+)", text))
    drm = bool(re.search(r"METHOD=SAMPLE-AES|com\.widevine|com\.apple\.streamingkeydelivery"
                         r"|com\.microsoft\.playready|edef8ba9-79d6", text, re.I))
    return {"variants": variants, "height": max(heights, default=None),
            "length": length or None, "drm": drm}


def parse_dash(text):
    m = re.search(r'mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"', text)
    length = sum(float(v or 0) * k for v, k in zip(m.groups(), (3600, 60, 1))) if m else None
    heights = [int(h) for h in re.findall(r'\bheight="(\d+)"', text)]
    return {"variants": [], "height": max(heights, default=None),
            "length": length or None, "drm": "<ContentProtection" in text}


_extractors = None


def video_page(url):
    """The clean link if yt-dlp knows this page as a single video, else None."""
    global _extractors
    if not url.startswith(("http://", "https://")):
        return None
    parts = urlsplit(url)
    if parts.netloc.endswith("youtube.com") and parts.path == "/watch":
        vid = parse_qs(parts.query).get("v")
        if vid:
            url = f"https://www.youtube.com/watch?v={vid[0]}"
    if _extractors is None:
        from yt_dlp.extractor import gen_extractor_classes
        _extractors = [e for e in gen_extractor_classes() if e.IE_NAME != "generic"]
    for e in _extractors:
        if e.suitable(url):
            return url if e.is_single_video(url) else None
    return None


class BrowserWatcher:
    def __init__(self, profile_dir, on_item, on_remove, on_state, extra_args=()):
        self.profile = Path(profile_dir)
        self.on_item, self.on_remove, self.on_state = on_item, on_remove, on_state
        self.extra_args = list(extra_args)
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.ws = None
        self.running = False
        self.ids = itertools.count(1)
        self._reset()

    def _reset(self):
        self.pending = {}    # command id -> future
        self.targets = {}    # page target id -> {url, title}
        self.roots = {}      # session id -> page target id
        self.requests = {}   # (session, request id) -> info
        self.items = {}      # item id -> item
        self.variant_of = {}  # variant url -> item id of its main playlist
        self.tasks = set()

    # ---- called from the app ----
    def open(self):
        asyncio.run_coroutine_threadsafe(self._open(), self.loop)

    def close(self):
        async def shut():
            if self.ws:
                await self._send("Browser.close")
        try:
            asyncio.run_coroutine_threadsafe(shut(), self.loop).result(3)
        except Exception:
            pass

    # ---- connection ----
    async def _open(self):
        if self.running:
            if self.ws and self.targets:
                await self._send("Target.activateTarget", {"targetId": next(iter(self.targets))})
            return
        self.running = True
        self.on_state("starting", "")
        error = ""
        try:
            async with await self._connect() as ws:
                self._reset()
                self.ws = ws
                self._task(self._setup())
                self.on_state("open", "")
                async for raw in ws:
                    self._receive(raw)
        except websockets.ConnectionClosed:
            pass
        except Exception as e:
            error = str(e) or type(e).__name__
        finally:
            self.ws = None
            self.running = False
            for f in self.pending.values():
                if not f.done():
                    f.cancel()
            self.on_state("closed", error)

    async def _connect(self):
        port_file = self.profile / "DevToolsActivePort"

        async def attempt():
            port, path = port_file.read_text().split()[:2]
            return await websockets.connect(f"ws://127.0.0.1:{port}{path}", max_size=None,
                                            ping_interval=None, proxy=None, compression=None)
        try:
            return await attempt()  # still open from last time
        except Exception:
            port_file.unlink(missing_ok=True)
        exe = next((b for b in BROWSERS if Path(b).exists()), None)
        if not exe:
            raise RuntimeError("Google Chrome was not found")
        self.profile.mkdir(parents=True, exist_ok=True)
        subprocess.Popen([exe, f"--user-data-dir={self.profile}", "--remote-debugging-port=0",
                          "--no-first-run", "--no-default-browser-check",
                          # without these Chrome delays videos while another window covers it
                          "--disable-features=CalculateNativeWinOcclusion",
                          "--disable-backgrounding-occluded-windows",
                          "--disable-renderer-backgrounding", *self.extra_args])
        for _ in range(100):
            await asyncio.sleep(0.2)
            try:
                return await attempt()
            except Exception:
                continue
        raise RuntimeError("Chrome did not start")

    async def _setup(self):
        await self._send("Target.setDiscoverTargets", {"discover": True})
        await self._send("Target.setAutoAttach", {
            "autoAttach": True, "waitForDebuggerOnStart": True, "flatten": True})
        while True:  # Chrome does not report title changes by itself
            await asyncio.sleep(1.5)
            await self._refresh()

    async def _refresh(self):
        for info in (await self._send("Target.getTargets"))["targetInfos"]:
            old = self.targets.get(info["targetId"])
            if info["type"] != "page" or old == {"url": info["url"], "title": info["title"]}:
                continue
            self._on_Target_targetInfoChanged({"targetInfo": info}, None)
            for item in list(self.items.values()):  # found before the page had its title
                if old and item["kind"] != "page" and item["page"] == info["url"] \
                        and item["title"] == old["title"] and old["title"] in info["url"]:
                    self._put(item["id"], title=info["title"])

    def _task(self, coro):
        t = self.loop.create_task(self._quiet(coro))
        self.tasks.add(t)
        t.add_done_callback(self.tasks.discard)

    @staticmethod
    async def _quiet(coro):
        try:
            await coro
        except (RuntimeError, websockets.ConnectionClosed, asyncio.CancelledError):
            pass  # the tab or frame went away meanwhile

    async def _send(self, method, params=None, session=None):
        import json
        if not self.ws:
            raise RuntimeError("The browser is closed")
        n = next(self.ids)
        msg = {"id": n, "method": method, "params": params or {}}
        if session:
            msg["sessionId"] = session
        self.pending[n] = fut = self.loop.create_future()
        await self.ws.send(json.dumps(msg))
        return await fut

    def _receive(self, raw):
        import json
        msg = json.loads(raw)
        if "id" in msg:
            fut = self.pending.pop(msg["id"], None)
            if fut and not fut.done():
                if "error" in msg:
                    fut.set_exception(RuntimeError(msg["error"].get("message", "")))
                else:
                    fut.set_result(msg.get("result", {}))
            return
        handler = getattr(self, "_on_" + msg["method"].replace(".", "_"), None)
        if handler:
            handler(msg.get("params", {}), msg.get("sessionId"))

    # ---- tabs and frames ----
    def _on_Target_attachedToTarget(self, p, parent):
        info, session = p["targetInfo"], p["sessionId"]
        self.roots[session] = info["targetId"] if info["type"] == "page" else self.roots.get(parent)
        self._task(self._watch(session))

    async def _watch(self, session):
        for method, params in (
                ("Network.enable", {}),
                ("Target.setAutoAttach", {"autoAttach": True, "waitForDebuggerOnStart": True,
                                          "flatten": True}),
                ("Runtime.runIfWaitingForDebugger", {})):
            try:
                await self._send(method, params, session)
            except RuntimeError:
                pass  # not every kind of target has every command

    def _on_Target_detachedFromTarget(self, p, _):
        session = p["sessionId"]
        self.roots.pop(session, None)
        for key in [k for k in self.requests if k[0] == session]:
            del self.requests[key]

    def _on_Target_targetInfoChanged(self, p, _):
        info = p["targetInfo"]
        if info["type"] == "page":
            self.targets[info["targetId"]] = {"url": info["url"], "title": info["title"]}
            self._task(self._check_page(info["url"], info["title"], info["url"]))

    _on_Target_targetCreated = _on_Target_targetInfoChanged

    def _on_Target_targetDestroyed(self, p, _):
        self.targets.pop(p["targetId"], None)

    async def _check_page(self, url, title, page_url):
        link = await self.loop.run_in_executor(None, video_page, url)
        if link:
            title = re.sub(r"^\(\d+\) | - YouTube$", "", title)
            self._put("page:" + link, url=link, kind="page", title=title, page=page_url,
                      headers={}, length=None, size=None, height=None, drm=False)

    # ---- network ----
    def _request(self, session, rid):
        return self.requests.setdefault((session, rid), {"headers": {}})

    def _add_headers(self, req, headers):
        for k, v in headers.items():
            if k.lower() in KEEP_HEADERS:
                req["headers"][KEEP_HEADERS[k.lower()]] = v

    def _on_Network_requestWillBeSent(self, p, session):
        req = self._request(session, p["requestId"])
        req["url"] = p["request"]["url"]
        self._add_headers(req, p["request"]["headers"])
        if p.get("type") == "Document":
            page = self.targets.get(self.roots.get(session), {})
            if page and p["request"]["url"] != page["url"]:  # a player from a known site in a frame
                self._task(self._check_page(p["request"]["url"], page["title"], page["url"]))

    def _on_Network_requestWillBeSentExtraInfo(self, p, session):
        self._add_headers(self._request(session, p["requestId"]), p["headers"])

    def _on_Network_responseReceived(self, p, session):
        req, res = self._request(session, p["requestId"]), p["response"]
        url, mime, kind = res["url"], res["mimeType"].lower(), p.get("type")
        path = urlsplit(url).path.lower()
        req["url"] = url
        if not url.startswith("http") or res["status"] >= 400 \
                or urlsplit(url).netloc.endswith("googlevideo.com"):
            return
        headers = {k.lower(): v for k, v in res["headers"].items()}
        total = headers.get("content-range", "").rpartition("/")[2] \
            or headers.get("content-length", "")
        size = int(total) if total.isdigit() else None
        if "mpegurl" in mime or path.endswith((".m3u8", ".m3u")):
            req["check"] = "hls"
        elif "dash+xml" in mime or path.endswith(".mpd"):
            req["check"] = "dash"
        elif kind == "Media" and (size is None or size >= MIN_FILE_SIZE) \
                and not mime.startswith("audio/"):
            self._found(session, req, "file", {"size": size})
        elif kind in ("XHR", "Fetch") and mime.startswith(TEXT_LIKE) \
                and (size is None or size < 3_000_000):
            req["check"] = "maybe"  # some players hide the playlist behind another type

    def _on_Network_loadingFinished(self, p, session):
        req = self.requests.pop((session, p["requestId"]), None)
        if req and req.get("check"):
            self._task(self._read_playlist(session, p["requestId"], req))

    def _on_Network_loadingFailed(self, p, session):
        self.requests.pop((session, p["requestId"]), None)

    async def _read_playlist(self, session, rid, req):
        await self._refresh()
        try:
            body = await self._send("Network.getResponseBody", {"requestId": rid}, session)
            text = body["body"]
            if body.get("base64Encoded"):
                import base64
                text = base64.b64decode(text).decode("utf-8", "replace")
        except RuntimeError:
            text = None
        if text is None:
            if req["check"] != "maybe":
                self._found(session, req, req["check"], {})
        elif text.lstrip("\ufeff \r\n").startswith("#EXTM3U"):
            self._found(session, req, "hls", parse_hls(text, req["url"]))
        elif "<MPD" in text[:2000]:
            self._found(session, req, "dash", parse_dash(text))

    # ---- the list of videos ----
    def _found(self, session, req, kind, info):
        url = req["url"]
        parent = self.variant_of.get(url)
        if parent in self.items:  # one quality of a video that is already listed
            if info.get("length") and not self.items[parent]["length"]:
                self._put(parent, length=info["length"])
            return
        length = info.get("length")
        for v in info.get("variants", ()):
            self.variant_of[v] = url
            if v in self.items:
                length = length or self.items.pop(v)["length"]
                self.items.pop(v, None)
                self.on_remove(v)
        page = self.targets.get(self.roots.get(session)) or {"url": "", "title": ""}
        self._put(url, url=url, kind=kind, title=page["title"], page=page["url"],
                  headers=dict(req["headers"]), length=length, size=info.get("size"),
                  height=info.get("height"), drm=info.get("drm", False))

    def _put(self, item_id, **fields):
        item = self.items.setdefault(item_id, {"id": item_id})
        if any(item.get(k) != v for k, v in fields.items()):
            item.update(fields)
            self.on_item(dict(item))

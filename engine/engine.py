"""Runs the download queue for the app. Talks to it in lines of JSON."""
import json
import os
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

out, lock = sys.stdout, threading.Lock()
sys.stdout = sys.stderr  # only our own messages may go to the app

sys.path.insert(0, str(Path(__file__).resolve().parent))
from updates import Updates  # noqa: E402

laptop, library, data, ffmpeg, node = sys.argv[1:6]
updates = Updates(Path(data) / "yt-dlp")
updates.use_newest()
try:
    from downloader import Downloader  # noqa: E402
except Exception:
    if not updates.drop():
        raise
    from downloader import Downloader  # noqa: E402


def say(message):
    with lock:
        out.write(json.dumps(message) + "\n")
        out.flush()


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


def answer(ask, url):
    try:
        link = video_page(url)
    except Exception:
        link = None
    say({"answer": ask, "link": link})


def main():
    downloads = Downloader({"laptop": laptop, "library": library}, Path(data) / "tmp", lambda job: say({"job": job}), {
        "ffmpeg_location": ffmpeg,
        "js_runtimes": {"node": {"path": node}},
        "cachedir": str(Path(data) / "cache"),
    })
    pages = ThreadPoolExecutor(1)
    threading.Thread(target=updates.watch, args=(lambda: say({"updated": True}),), daemon=True).start()
    for line in sys.stdin:
        m = json.loads(line)
        if m["do"] == "page":
            pages.submit(answer, m["ask"], m["url"])
        elif m["do"] == "link":
            downloads.add_link(m["url"], m["place"])
        elif m["do"] == "stream":
            downloads.add_stream(m["url"], m["name"], m["headers"], m["place"])
        elif m["do"] == "cancel":
            downloads.cancel(m["id"])
        elif m["do"] == "again":
            downloads.again(m)
    os._exit(0)  # the app was closed, or wants a fresh engine


main()

"""Download queue: one video at a time, the rest wait their turn."""
import itertools
import re
import shutil
import threading
import time
from pathlib import Path

import yt_dlp
from yt_dlp.utils import DownloadCancelled, sanitize_filename

ACTIVE = ("checking", "queued", "downloading")


class _Silent:
    def debug(self, msg): pass
    info = warning = error = debug


def explain(error):
    text = re.sub(r"\x1b\[[\d;]*m", "", str(error)).strip()
    low = text.lower()
    if "drm" in low:
        return "Protected (DRM), can't be downloaded"
    if "unsupported url" in low or "no video formats" in low:
        return "No video found at this link. Open it in the browser and press play"
    if "403" in low or "410" in low:
        return "The site refused. Play the video again and re-add it"
    if "getaddrinfo" in low or "failed to resolve" in low or "timed out" in low:
        return "No connection to the site"
    return re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*)?", "", text).splitlines()[0][:160] if text else "Failed"


class Downloader:
    def __init__(self, places, tmp, on_change, options):
        self.places = {k: Path(v) for k, v in places.items()}  # where a video can be saved
        self.tmp = Path(tmp)
        self.on_change = on_change
        self.options = options  # where yt-dlp finds its helpers
        self.jobs = {}
        self.ids = itertools.count(int(time.time() * 1000))  # never the same after a restart
        self.cond = threading.Condition(threading.RLock())
        shutil.rmtree(self.tmp, ignore_errors=True)  # leftovers of cancelled downloads
        threading.Thread(target=self._work, daemon=True).start()

    # ---- called from the app ----
    def add_link(self, url, place):
        """A normal page link: look up its title first; playlists become many rows."""
        url = url.strip()
        if "://" not in url:
            url = "https://" + url
        job = self._new(url, url, {}, "checking", place)
        threading.Thread(target=self._check, args=(job,), daemon=True).start()

    def add_stream(self, url, name, headers, place):
        self._new(url, name, headers, "queued", place)

    def cancel(self, job_id):
        with self.cond:
            job = self.jobs.get(job_id)
            if job and job["state"] in ACTIVE:
                running = job["state"] == "downloading"
                job["cancel"] = True
                self._set(job, state="cancelled", text="Cancelled")
                if not running:
                    self._clean(job)

    def again(self, old):
        """Try a job again, also one that an earlier engine did not finish."""
        with self.cond:
            job = self.jobs.get(old["id"])
            if not job:
                job = {"id": old["id"], "url": old["url"], "headers": old["headers"], "cancel": False,
                       "place": old["place"], "state": "failed", "checked": old["checked"],
                       "name": old["name"], "text": ""}
                self.jobs[job["id"]] = job
            if job["state"] not in ("failed", "cancelled") or job.get("busy"):
                return
            job["cancel"] = False
            if job["checked"]:
                self._set(job, state="queued", text="Waiting", name=self._unique(job["name"], job))
                return
            self._set(job, state="checking", text="Checking the link")
        threading.Thread(target=self._check, args=(job,), daemon=True).start()

    def active(self):
        with self.cond:
            return sum(j["state"] in ACTIVE for j in self.jobs.values())

    # ---- internals ----
    def _new(self, url, name, headers, state, place):
        with self.cond:
            job = {"id": next(self.ids), "url": url, "headers": headers, "cancel": False, "place": place,
                   "state": None, "checked": state == "queued", "name": name, "text": ""}
            if job["checked"]:
                job["name"] = self._unique(name, job)
            self.jobs[job["id"]] = job
            self._set(job, state=state,
                      text="Waiting" if state == "queued" else "Checking the link")
            return job

    def _set(self, job, **fields):
        with self.cond:
            job.update(fields)
            self.on_change({k: job[k] for k in ("id", "name", "state", "text", "place", "url", "headers", "checked")})
            self.cond.notify_all()

    def _unique(self, name, job):
        base = sanitize_filename(name).strip(" .")[:150] or "Video"
        dest = self.places[job["place"]]
        taken = {p.stem.lower() for p in dest.glob("*")} if dest.exists() else set()
        taken |= {j["name"].lower() for j in self.jobs.values()
                  if j is not job and j["place"] == job["place"] and j["state"] not in ("failed", "cancelled")}
        result, n = base, 2
        while result.lower() in taken:
            result, n = f"{base} ({n})", n + 1
        return result

    def _options(self, job, **more):
        return {
            "quiet": True, "no_warnings": True, "noprogress": True, "logger": _Silent(),
            "noplaylist": True, "socket_timeout": 30,
            "http_headers": dict(job["headers"]),
            **self.options,
            **more,
        }

    def _check(self, job):
        try:
            with yt_dlp.YoutubeDL(self._options(job, extract_flat="in_playlist",
                                                playlistend=1000)) as ydl:
                info = ydl.extract_info(job["url"], download=False)
            entries = info.get("entries")
            with self.cond:
                if job["cancel"]:
                    return
                if entries is None:
                    job["checked"] = True
                    self._set(job, state="queued", text="Waiting",
                              name=self._unique(info.get("title") or job["url"], job))
                    return
                entries = [e for e in entries if e and (e.get("url") or e.get("webpage_url"))]
                if not entries:
                    raise ValueError("No video found at this link")
                for i, e in enumerate(entries):
                    name = e.get("title") or f"{info.get('title') or 'Video'} {i + 1}"
                    url = e.get("url") or e["webpage_url"]
                    if i:
                        self._new(url, name, {}, "queued", job["place"])
                    else:
                        job.update(url=url, checked=True)
                        self._set(job, state="queued", text="Waiting", name=self._unique(name, job))
        except Exception as e:
            if not job["cancel"]:
                self._set(job, state="failed", text=explain(e))

    def _work(self):
        while True:
            with self.cond:
                job = next((j for j in self.jobs.values()
                            if j["state"] == "queued" and not j.get("busy")), None)
                if not job:
                    self.cond.wait()
                    continue
                job["busy"] = True
                self._set(job, state="downloading", text="Starting")
            try:
                self._download(job)
                state, text = "done", "Done"
            except Exception as e:
                state, text = "failed", explain(e)
            with self.cond:
                job["busy"] = False
                if state == "done" or job["cancel"]:
                    self._clean(job)
                if job["cancel"] and state != "done":
                    state, text = "cancelled", "Cancelled"
                self._set(job, state=state, text=text)

    def _clean(self, job):
        shutil.rmtree(self.tmp / str(job["id"]), ignore_errors=True)

    def _download(self, job):
        def progress(d):
            if job["cancel"]:
                raise DownloadCancelled()
            if d["status"] != "downloading":
                return
            total = d.get("total_bytes") or d.get("total_bytes_estimate")
            if d.get("fragment_count"):
                part = (d.get("fragment_index") or 0) / d["fragment_count"]
            else:
                part = d["downloaded_bytes"] / total if total else None
            sound = (d.get("info_dict") or {}).get("vcodec") == "none"
            bits = ["Sound" if sound else "Video"]
            bits.append(f"{min(part, 1):.0%}" if part is not None
                        else f"{d['downloaded_bytes'] / 1e6:.0f} MB")
            if d.get("speed"):
                bits.append(f"{d['speed'] / 1e6:.1f} MB/s")
            if d.get("eta"):
                m, s = divmod(int(d["eta"]), 60)
                bits.append(f"{m}:{s:02d} left")
            self._set(job, text="  ".join(bits))

        def finishing(d):
            if job["cancel"]:
                raise DownloadCancelled()
            if d["status"] == "started":
                self._set(job, text="Finishing")

        dest = self.places[job["place"]]
        dest.mkdir(parents=True, exist_ok=True)
        with yt_dlp.YoutubeDL(self._options(
                job,
                format="bv*+ba/b",
                format_sort=["res:1080", "vcodec:h264", "acodec:aac"],
                merge_output_format="mp4",
                postprocessors=[{"key": "FFmpegVideoRemuxer", "preferedformat": "mp4"}],
                outtmpl=job["name"].replace("%", "%%") + ".%(ext)s",
                paths={"home": str(dest), "temp": str(self.tmp / str(job["id"]))},
                retries=10, fragment_retries=10, skip_unavailable_fragments=False,
                concurrent_fragment_downloads=8,  # keeps its share of the line while a page loads
                progress_hooks=[progress], postprocessor_hooks=[finishing])) as ydl:
            info = ydl.extract_info(job["url"], download=True)
        if info.get("entries") is not None:
            info = next((e for e in info["entries"] if e), {})
        files = [d.get("filepath") for d in info.get("requested_downloads") or ()]
        if not files or not all(f and Path(f).exists() for f in files):
            raise RuntimeError("The video was not saved")

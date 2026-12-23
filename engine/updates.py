"""Keeps yt-dlp fresh: sites change often, and a copy that never updates stops working.

New versions come from PyPI into the app's data folder, are tried out in a separate
process first, and are used from the next start of the engine. The copy that came with
the app is never touched, so there is always one to fall back on.
"""
import hashlib
import importlib.metadata
import io
import re
import shutil
import subprocess
import sys
import time
import zipfile
from pathlib import Path

HOURS_BETWEEN_CHECKS = 12
TRY_OUT = "import sys; sys.path.insert(0, sys.argv[1]); import yt_dlp, yt_dlp_ejs; " \
          "assert yt_dlp.__file__.startswith(sys.argv[1]); " \
          "from yt_dlp.extractor import gen_extractor_classes; gen_extractor_classes(); yt_dlp.YoutubeDL({'quiet': True})"


def number(version):
    return tuple(int(n) for n in re.findall(r"\d+", version))


class Updates:
    def __init__(self, folder):
        self.folder = Path(folder)
        self.current = importlib.metadata.version("yt-dlp")  # the copy that came with the app
        self.using = None

    def use_newest(self):
        """Call before yt_dlp is imported."""
        found = [d for d in self.folder.glob("*") if d.is_dir()]
        good = [d for d in found if re.fullmatch(r"[\d.]+", d.name) and number(d.name) > number(self.current)]
        if good:
            self.using = max(good, key=lambda d: number(d.name))
            self.current = self.using.name
            sys.path.insert(0, str(self.using))
        for d in found:
            if d != self.using:
                shutil.rmtree(d, ignore_errors=True)

    def drop(self):
        """The updated copy does not load: go back to the one that came with the app."""
        if not self.using:
            return False
        sys.path.remove(str(self.using))
        for name in [m for m in sys.modules if m.split(".")[0] in ("yt_dlp", "yt_dlp_ejs")]:
            del sys.modules[name]
        shutil.rmtree(self.using, ignore_errors=True)
        self.using = None
        self.current = importlib.metadata.version("yt-dlp")
        return True

    def watch(self, on_ready):
        """Checks now and then, for as long as the app is open."""
        time.sleep(5)  # the window comes first
        stamp = self.folder / "checked"
        while True:
            try:
                age = time.time() - stamp.stat().st_mtime
            except OSError:
                age = float("inf")
            wait = HOURS_BETWEEN_CHECKS * 3600 - age
            if not 0 < wait <= HOURS_BETWEEN_CHECKS * 3600:
                try:
                    ready = self.fetch()
                    self.folder.mkdir(parents=True, exist_ok=True)
                    stamp.touch()
                    if ready:
                        on_ready()
                        return  # the engine is about to be started again
                    continue
                except Exception:
                    wait = 3600  # no internet, or PyPI is having a bad day
            time.sleep(wait)

    def fetch(self):
        """Downloads a newer yt-dlp if there is one. True when it is ready to use."""
        import requests

        def about(path):
            answer = requests.get(f"https://pypi.org/pypi/{path}/json", timeout=30)
            answer.raise_for_status()
            return answer.json()

        def unpack(package, target):
            wheel = next(u for u in package["urls"] if u["filename"].endswith("-py3-none-any.whl"))
            answer = requests.get(wheel["url"], timeout=60)
            answer.raise_for_status()
            if hashlib.sha256(answer.content).hexdigest() != wheel["digests"]["sha256"]:
                raise ValueError("damaged download")
            zipfile.ZipFile(io.BytesIO(answer.content)).extractall(target)

        newest = about("yt-dlp")
        version = newest["info"]["version"]
        if newest["info"].get("yanked") or number(version) <= number(self.current):
            return False
        new = self.folder / f"new-{version}"
        shutil.rmtree(new, ignore_errors=True)
        new.mkdir(parents=True)
        try:
            unpack(newest, new)
            # yt-dlp names the exact version of its YouTube helper
            helper = next(m[1] for r in newest["info"]["requires_dist"] if (m := re.match(r"yt-dlp-ejs==([\w.]+)", r)))
            unpack(about(f"yt-dlp-ejs/{helper}"), new)
            test = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-c", TRY_OUT, str(new)], timeout=120,
                                  stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  creationflags=subprocess.CREATE_NO_WINDOW)
            if test.returncode:
                return False  # does not work here; the next version may
            new.rename(self.folder / version)
            return True
        finally:
            shutil.rmtree(new, ignore_errors=True)

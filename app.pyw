"""Video Downloader: paste a link, or play a video in the app's browser and save it."""
import ctypes
import os
import queue
import re
import sys
import tkinter as tk
from pathlib import Path
from tkinter import messagebox, simpledialog, ttk
from urllib.parse import urlsplit

from browser import BrowserWatcher
from downloader import Downloader

APP = Path(__file__).resolve().parent
DEST = Path.home() / "Downloads" / "Videos"
BG, INK, SOFT, ACCENT = "#f6f7f9", "#1c2430", "#667080", "#2f5fd0"


def clock(seconds):
    m, s = divmod(round(seconds), 60)
    h, m = divmod(m, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


class App:
    def __init__(self, root, dest=DEST, data=APP / "data", browser_args=()):
        self.root, self.dest = root, Path(dest)
        self.events = queue.Queue()
        self.found = {}       # item id -> item
        self.last_name = {}   # page link -> name used last time
        put = self.events.put
        self.downloads = Downloader(dest, Path(data) / "tmp", lambda j: put(("job", j)))
        self.browser = BrowserWatcher(
            Path(data) / "browser", lambda i: put(("item", i)), lambda i: put(("gone", i)),
            lambda s, e: put(("browser", (s, e))), browser_args)
        self.build()
        root.protocol("WM_DELETE_WINDOW", self.quit)
        self.poll()

    def build(self):
        r = self.root
        r.title("Video Downloader")
        r.configure(bg=BG)
        scale = r.winfo_fpixels("1i") / 96
        px = lambda n: round(n * scale)
        r.geometry(f"{px(860)}x{px(640)}")
        r.minsize(px(680), px(520))
        st = ttk.Style()
        st.theme_use("clam")
        st.configure(".", background=BG, foreground=INK, font=("Segoe UI", 10))
        st.configure("H.TLabel", font=("Segoe UI Semibold", 12))
        st.configure("S.TLabel", foreground=SOFT)
        st.configure("TButton", padding=(px(12), px(6)), background="#e6e9ef", borderwidth=0)
        st.map("TButton", background=[("disabled", "#eef0f4"), ("active", "#d9dee7")],
               foreground=[("disabled", "#a3abb8")])
        st.configure("A.TButton", background=ACCENT, foreground="white")
        st.map("A.TButton", background=[("disabled", "#b9c7ea"), ("active", "#254fb3")],
               foreground=[("disabled", "white")])
        st.configure("TEntry", padding=px(6), fieldbackground="white")
        st.configure("Treeview", rowheight=px(28), background="white", fieldbackground="white",
                     borderwidth=0)
        st.configure("Treeview.Heading", background="#e9ecf1", foreground=SOFT, relief="flat",
                     padding=(px(6), px(4)))
        st.map("Treeview", background=[("selected", "#dbe5fb")], foreground=[("selected", INK)])

        box = ttk.Frame(r, padding=px(18))
        box.pack(fill="both", expand=True)
        box.columnconfigure(0, weight=1)
        box.rowconfigure(4, weight=1)
        box.rowconfigure(7, weight=1)

        ttk.Label(box, text="Paste a link", style="H.TLabel").grid(row=0, column=0, sticky="w")
        line = ttk.Frame(box)
        line.grid(row=1, column=0, sticky="ew", pady=(px(6), px(18)))
        line.columnconfigure(0, weight=1)
        self.link = ttk.Entry(line, font=("Segoe UI", 10))
        self.link.grid(row=0, column=0, sticky="ew", padx=(0, px(8)))
        self.link.bind("<Return>", lambda e: self.add_link())
        ttk.Button(line, text="Download", style="A.TButton", command=self.add_link).grid(row=0, column=1)

        head = ttk.Frame(box)
        head.grid(row=2, column=0, sticky="ew")
        head.columnconfigure(0, weight=1)
        ttk.Label(head, text="Videos playing in the browser", style="H.TLabel").grid(row=0, column=0, sticky="w")
        self.browser_btn = ttk.Button(head, text="Open browser", command=self.browser.open)
        self.browser_btn.grid(row=0, column=1, padx=(0, px(8)))
        self.save_btn = ttk.Button(head, text="Download selected", style="A.TButton",
                                   command=self.add_found)
        self.save_btn.grid(row=0, column=2)
        self.hint = ttk.Label(box, style="S.TLabel",
                              text="Open the browser, go to the site and press play. The video appears here.")
        self.hint.grid(row=3, column=0, sticky="w", pady=(px(2), px(6)))
        self.videos = self.table(box, 4, (("name", "Page", 400), ("length", "Length", 90),
                                          ("quality", "Quality", 90), ("site", "From", 180)), px)
        self.videos.bind("<<TreeviewSelect>>", lambda e: self.buttons())
        self.videos.bind("<Double-1>", lambda e: self.videos.identify_row(e.y) and self.add_found())

        head = ttk.Frame(box)
        head.grid(row=5, column=0, sticky="ew", pady=(px(18), px(6)))
        head.columnconfigure(0, weight=1)
        ttk.Label(head, text="Downloads", style="H.TLabel").grid(row=0, column=0, sticky="w")
        self.cancel_btn = ttk.Button(head, text="Cancel", command=lambda: self.each(self.downloads.cancel))
        self.cancel_btn.grid(row=0, column=1, padx=(0, px(8)))
        self.retry_btn = ttk.Button(head, text="Try again", command=lambda: self.each(self.downloads.retry))
        self.retry_btn.grid(row=0, column=2, padx=(0, px(8)))
        ttk.Button(head, text="Open folder", command=self.open_folder).grid(row=0, column=3)
        self.queue = self.table(box, 7, (("name", "Name", 430), ("status", "Status", 330)), px)
        self.queue.bind("<<TreeviewSelect>>", lambda e: self.buttons())
        self.states = {}
        self.buttons()

    def table(self, parent, row, columns, px):
        frame = ttk.Frame(parent)
        frame.grid(row=row, column=0, sticky="nsew")
        frame.columnconfigure(0, weight=1)
        frame.rowconfigure(0, weight=1)
        tree = ttk.Treeview(frame, columns=[c[0] for c in columns], show="headings", height=4)
        for i, (key, title, width) in enumerate(columns):
            tree.heading(key, text=title, anchor="w")
            tree.column(key, width=px(width), stretch=i == 0 or len(columns) == 2)
        bar = ttk.Scrollbar(frame, command=tree.yview)
        tree.configure(yscrollcommand=bar.set)
        tree.grid(row=0, column=0, sticky="nsew")
        bar.grid(row=0, column=1, sticky="ns")
        return tree

    # ---- actions ----
    def add_link(self):
        url = self.link.get().strip()
        if url:
            self.downloads.add_link(url)
            self.link.delete(0, "end")

    def add_found(self):
        for item_id in self.videos.selection():
            item = self.found[item_id]
            if item["kind"] == "page":
                self.downloads.add_link(item["url"])
                continue
            if item["drm"]:
                messagebox.showinfo("Video Downloader", "This video is protected (DRM) and can't be downloaded.")
                continue
            length = f" ({clock(item['length'])})" if item["length"] else ""
            name = simpledialog.askstring("Name", f"Save this video{length} as:", parent=self.root,
                                          initialvalue=self.suggest(item))
            if name and name.strip():
                self.last_name[item["page"]] = name.strip()
                self.downloads.add_stream(item["url"], name.strip(), item["headers"])

    def suggest(self, item):
        """Same page as last time (many episodes, one link): offer the next number."""
        last = self.last_name.get(item["page"])
        m = re.fullmatch(r"(.*?)(\d+)", last) if last else None
        if m:
            return f"{m[1]}{int(m[2]) + 1:0{len(m[2])}d}"
        return item["title"] or "Video"

    def each(self, action):
        for iid in self.queue.selection():
            action(int(iid))

    def open_folder(self):
        self.dest.mkdir(parents=True, exist_ok=True)
        os.startfile(self.dest)

    def buttons(self):
        chosen = {self.states.get(i) for i in self.queue.selection()}
        on = lambda b, yes: b.state(["!disabled" if yes else "disabled"])
        on(self.save_btn, self.videos.selection())
        on(self.cancel_btn, chosen & {"checking", "queued", "downloading"})
        on(self.retry_btn, chosen & {"failed", "cancelled"})

    # ---- updates from the background ----
    def poll(self):
        try:
            while True:
                kind, data = self.events.get_nowait()
                getattr(self, "show_" + kind)(data)
        except queue.Empty:
            pass
        self.root.after(100, self.poll)

    def show_item(self, item):
        iid = item["id"]
        new = iid not in self.found
        self.found[iid] = item
        length = clock(item["length"]) if item["length"] else \
            f"{item['size'] / 1e6:.0f} MB" if item["size"] else ""
        quality = "Protected" if item["drm"] else f"{item['height']}p" if item["height"] else ""
        values = (item["title"] or item["page"], length, quality,
                  urlsplit(item["url"]).netloc.removeprefix("www."))
        if new:
            self.videos.insert("", 0, iid=iid, values=values)
            self.videos.selection_set(iid)
            self.videos.see(iid)
        else:
            self.videos.item(iid, values=values)

    def show_gone(self, iid):
        if self.found.pop(iid, None):
            self.videos.delete(iid)
            rows = self.videos.get_children()
            if rows and not self.videos.selection():
                self.videos.selection_set(rows[0])

    def show_job(self, job):
        iid = str(job["id"])
        self.states[iid] = job["state"]
        values = (job["name"], job["text"])
        if self.queue.exists(iid):
            self.queue.item(iid, values=values)
        else:
            self.queue.insert("", "end", iid=iid, values=values)
            self.queue.see(iid)
        self.buttons()

    def show_browser(self, data):
        state, error = data
        self.browser_btn.configure(text={"starting": "Opening…", "open": "Show browser"}.get(state, "Open browser"))
        if state == "starting":
            for iid in list(self.found):
                self.show_gone(iid)
        if error:
            messagebox.showerror("Video Downloader", f"The browser could not be opened.\n\n{error}")

    def quit(self):
        n = self.downloads.active()
        if n and not messagebox.askokcancel(
                "Video Downloader", f"{n} download{'s are' if n > 1 else ' is'} not finished. Close anyway?"):
            return
        self.root.withdraw()
        self.browser.close()
        self.root.destroy()


def main():
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW(None, False, "VideoDownloaderApp")
    already = ctypes.get_last_error() == 183
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("VideoDownloaderApp")
    except OSError:
        pass
    root = tk.Tk()
    icon = APP / "icon.ico"
    if icon.exists():
        root.iconbitmap(default=str(icon))
    if already:
        root.withdraw()
        messagebox.showinfo("Video Downloader", "Video Downloader is already open.")
        sys.exit()
    App(root)
    root.mainloop()


if __name__ == "__main__":
    main()

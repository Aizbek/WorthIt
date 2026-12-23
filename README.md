# WorthIt

A Windows app that saves videos from the web. Play a video in its built-in browser, press Download, and watch it later, even without internet.

**[Download WorthIt for Windows](https://github.com/Aizbek/WorthIt/releases/latest/download/WorthIt-Setup.exe)** · [Website](https://aizbek.github.io/WorthIt/)

![The WorthIt library](site/library.png)

- Shows only the video you are watching, with its episode number
- One download at a time, the rest wait in a queue
- Save to the laptop or to the app's own library
- Groups the library by show
- Keeps its downloader (yt-dlp) up to date by itself

Protected (DRM) videos, such as Netflix, can't be saved.

## Folders

| Folder | What is in it |
|---|---|
| `app` | The window, the built-in browser and the library (Electron) |
| `engine` | The downloader (Python, yt-dlp, FFmpeg) |
| `site` | Pictures for the website |
| `index.html` | The website |

## Build it yourself

You need Windows and [Node.js](https://nodejs.org).

1. Install WorthIt, then copy `python` and `bin` from `resources\engine` in its install folder into `engine`. They are too big for this repository.
2. Run `npm install` and then `npm run build` in `app`.

The installer appears in `app\dist`. The licences of the included programs are in [engine/THIRD-PARTY.txt](engine/THIRD-PARTY.txt).

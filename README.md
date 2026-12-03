# SayLoud

[![Chrome Web Store](https://img.shields.io/chrome-web-store/v/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=Chrome%20Web%20Store&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)
[![Chrome Web Store users](https://img.shields.io/chrome-web-store/users/ipfkdkhaoiecfnffcmognjdmglmoijoh?label=users&logo=googlechrome)](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh)

**English** · [中文](README.zh.md) · [日本語](README.ja.md)

SayLoud reads web pages and PDFs aloud in Chrome. Every voice highlights the active sentence, and voices with word timings — browser voices, the built-in on-device Kokoro 82M model, and timestamped cloud services — light up each word as it is spoken.

![Reading a web page with SayLoud](assets/reading.png)

## What it does

- **A 28px control bar, not a bulky popup.** Click the toolbar icon and a slim capsule slides in on the right edge: remaining-time progress ring, play/pause, previous/next sentence, playback speed, floating caption window, settings shortcut, and close.
- **Zero-DOM-mutation sentence and word highlighting.** Highlights are painted through the CSS Custom Highlight API (`::highlight()`), leaving complex single-page apps untouched.
- **Click any sentence to start there.** Playback speed (`0.5×–3×`) and volume (`0–150%`, with gain boost on local and cloud audio) take effect immediately on the sentence playing now.
- **Built-in PDF reader.** Read online papers (including extension-less URLs like `arxiv.org/pdf/…`) or local PDF files from Page 1 while later pages extract in the background — with `arXiv` watermark filtering, soft line-wrap healing, thumbnails, table of contents, search, and password support.
- **Uninterrupted across tabs, with smart auto-scroll and floating captions.** Audio keeps playing when you switch tabs. Auto-scroll follows the active sentence until you scroll manually, then pauses and offers a **Back to position** button. A movable Picture-in-Picture **caption window** keeps the current sentence on top of all windows.
- **Works out of the box.** Chrome's built-in voices need no account, no API key, and no network connection.

## Three ways to listen

| | Requirements | Privacy | Word highlighting |
|---|---|---|---|
| **Browser voice** | None | 100% local — uses OS / browser speech | From browser word events |
| **On-device model** | One-time `325.5 MB` download | 100% local — runs inside Chrome | Measured from model token durations |
| **Cloud service** | Your own API key | Sent directly from Chrome to your service | From service timestamps when supported |

### On this device

Download **Kokoro 82M** (`FP32`, `325.5 MB`, Apache-2.0) once in the **Models** tab to get **41 voices** across English (`en-US`, `en-GB`), Chinese (`zh-CN`), and Japanese (`ja`). Individual voice style files are fetched on demand the first time each voice is used.

Text preprocessing runs inside a dedicated WebAssembly worker built in Rust (`crates/phonemize`), combining WeText FST number/date normalization with language-specific G2P (CMU Dict + NRL rules for English, `jieba` + Mandarin tone sandhi & erhua for Chinese, and `lindera` UniDic for Japanese). Phoneme spans are traced against the timestamped ONNX model's per-token `durations` output so words highlight accurately with zero cloud traffic and no API key.

Choose **WebGPU** (recommended when available) or **WASM (CPU)**, and download from **Auto**, **Hugging Face**, **ModelScope**, or a **custom mirror** (`http://` or `https://`).

<img src="assets/panel-models.png" width="320" alt="The Models tab: download source, Kokoro 82M FP32 with word highlighting, and execution device">

### Cloud services (Bring Your Own Key)

Plug in your own credentials to stream or synthesize through:

- **DashScope (阿里云百炼)** — `CosyVoice` (v3 and later report word timings) and `Qwen-TTS` across China (`cn-beijing`) and Singapore (`ap-southeast-1`) regions
- **火山引擎豆包 TTS** — Volcano Engine Doubao (`seed-tts-1.0` with word timings, or `seed-tts-2.0` sentence-level)
- **OpenAI-compatible** — any `/v1/audio/speech` server, including a self-hosted **Kokoro-FastAPI** instance (with optional `/dev/captioned_speech` word timings and custom extra headers)
- **ElevenLabs** — word-level highlighting via the `with-timestamps` endpoint
- **Azure Speech** — Azure AI Speech over the Speech SDK WebSocket with word boundary timings

Credentials stay in `chrome.storage.local` on your machine. A configurable **local audio cache** (`50 / 100 / 200 / 500 MB`, default `200 MB`) saves synthesized clips on disk so re-reading sentences is instant and costs zero extra tokens.

<img src="assets/panel-settings.png" width="320" alt="The Settings tab: voice services list">

## Reading PDFs

SayLoud includes a dedicated **EmbedPDF (PDFium WebAssembly)** viewer because Chrome's built-in PDF plugin exposes no readable DOM to extensions.

![Reading a PDF in SayLoud](assets/pdf.png)

You can open a PDF in three ways:

1. **Click the toolbar icon on any open PDF tab** — works on `.pdf` URLs as well as extension-less paper URLs such as `https://arxiv.org/pdf/1706.03762` (detected by `document.contentType`).
2. **Turn on "Open PDFs in SayLoud" in Settings** — installs a dynamic redirect rule so `http(s)` PDF links open straight in SayLoud's viewer.
3. **Pick a local `.pdf` file** directly inside the viewer (password-protected documents are supported).

Each page is handed to the playback engine as soon as PDFium extracts its text, so Page 1 begins speaking immediately without waiting for a long document to finish loading. Before sentence splitting, SayLoud strips vertical `arXiv` margin stamps and unmapped glyph garbage, joins soft-wrapped lines, protects abbreviations and decimal dots (`Fig. 1`, `et al.`, `3.14`), and clips highlight rectangles cleanly to sentence boundaries. Note that playback follows the PDF content stream's text order, so multi-column pages may occasionally read out of visual column order.

## Using it

1. Open any article or PDF and click the **SayLoud** icon in the toolbar. Until you click, SayLoud injects nothing into the pages you browse.
2. Press **Play** on the right-edge bar, or click any sentence on the page to start reading from there.
3. Open the side panel's **Reading** tab to check session progress, adjust volume and speed, or toggle **Auto-scroll**; use **Settings** to pick and search voices (tagged when they support `word timings`), switch interface language (**English**, **中文**, **日本語**, or follow the browser), manage the audio cache, or toggle automatic PDF opening.

<img src="assets/panel-reading.png" width="320" alt="The Reading tab: volume, speed, auto-scroll, and reading session">

Click **Caption window** on the control bar to pop out an always-on-top Picture-in-Picture window that tracks the active sentence and word while you work in other tabs or apps:

<img src="assets/caption.png" width="420" alt="The floating caption window showing the current sentence and position">

## Privacy & permissions

SayLoud has no backend server, no accounts, and no telemetry.

- **No standing site access on install.** Build hooks strip `<all_urls>` from `host_permissions`; clicking the toolbar icon uses `activeTab` to access only the tab you invoked it on.
- **On-device modes stay local.** Browser voices and Kokoro 82M never send page text over the network (model downloads fetch only static weights and dictionaries from your chosen host).
- **Scoped optional permissions.** Runtime host access is requested only in two cases: configuring Volcengine (`openspeech.bytedance.com`, required by its CORS preflight) or enabling automatic PDF redirection (`http://*/*`, `https://*/*`, released again when turned off).

See [PRIVACY.md](PRIVACY.md) for the full privacy policy.

## Install

Requires **Chrome 116 or later**.

[Install SayLoud from the Chrome Web Store](https://chromewebstore.google.com/detail/sayloud/ipfkdkhaoiecfnffcmognjdmglmoijoh) for automatic updates.

To install a pre-release or custom build from a packaged zip instead:

1. Open `chrome://extensions` and enable **Developer mode**.
2. Download `sayloud-<version>-chrome.zip` from **Assets** on the [Releases](https://github.com/hr3lxphr6j/sayloud/releases) page and drag it onto `chrome://extensions` (or unzip it into a permanent folder and click **Load unpacked**).

To build from source (Node.js 22+, pnpm 9+, Rust with `wasm32-unknown-unknown`, and `wasm-pack`), see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. Architecture, testing, and dictionary/phoneme pipeline documentation live in [CONTRIBUTING.md](CONTRIBUTING.md) and [`crates/phonemize/README.md`](crates/phonemize/README.md).

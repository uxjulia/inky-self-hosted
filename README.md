# Inky

Self-hosted companion app for CrossInk devices. The MVP stores OPDS catalogs,
WebDAV libraries, RSS/Atom feeds, and local uploads; imports books/articles into
a local library; optimizes EPUBs with the vendored `auto-epub-optimizer` Python
pipeline; and sends files to an X3/X4 running CrossInk File Transfer mode.

## Run With Docker Compose

```bash
cp .env.example .env
docker compose up --build
```

Open:

```text
http://localhost:3000
```

### Basic Auth

For a self-hosted install, set both auth variables in `.env` before starting
Compose:

```bash
INKY_AUTH_USERNAME=your-user
INKY_AUTH_PASSWORD=choose-a-long-password
```

When both values are set, the API requires HTTP Basic Auth and the web app shows
a sign-in screen. Leave either value blank to disable authentication. Basic Auth
protects against casual access on a trusted private network; use HTTPS or a VPN
if you expose Inky outside your LAN.

The in-app guide is available at:

```text
http://localhost:3000/#help
```

The API is also exposed at:

```text
http://localhost:8000
```

To expose an existing local library folder in the app, set this in `.env` before
starting Docker Compose:

```bash
INKY_LOCAL_LIBRARY_PATH=/path/to/your/books
```

Docker mounts that folder read-only at `/library`. Inky scans `.epub`, `.txt`,
`.xtc`, `.xtch`, `.bmp`, and `.png` files from there into the Local Library view
so they can be sent to a device without importing or copying them into Inky
storage. Only EPUBs are optimized before sending.

## Deployment Modes

Inky has three frontend modes:

- `self-hosted`: private backend-backed app. Sources, Local Library, optimizer
  jobs, and sends use the local FastAPI backend.
- `public`: public backend-backed app. Visitors can browse backend-seeded
  sources, but their Local Library stays in their browser and sends use USB
  only. Pair this with `INKY_PUBLIC_READ_ONLY=1` on the backend.
- `hosted`: static browser-only app. No backend sources are used; visitors add
  EPUBs in the browser, optimize locally, and send over USB.

## Hosted Browser Build

Use the `hosted` build for a public static frontend where users add an EPUB,
optimize it locally in their browser, and send it to a CrossInk device over USB.
This mode does not use the FastAPI backend, and files are not uploaded to an
Inky server.

```bash
npm run build:hosted
```

Deploy the generated `frontend/dist` folder to any static host. The hosted build:

- Starts in local-file mode and stores selected EPUBs in that browser's local
  storage until the user removes them.
- Uses the browser-side EPUB optimizer before USB sends.
- Uses Web Serial for USB transfer, so users need Chrome or Edge on desktop and
  the site must be served over HTTPS.
- Does not include OPDS, WebDAV, RSS/Atom, local folder browsing, or backend
  article conversion.

The current private self-hosted default remains
`VITE_INKY_APP_MODE=self-hosted`.

## Deploy On Railway

Railway should use the root `Dockerfile`, which builds the React frontend and
runs it with the FastAPI backend in one web service. The included `railway.json`
selects Dockerfile builds and checks `/api/health` after deploy.

The Railway build uses `VITE_INKY_APP_MODE=public` by default. That lets the
public app read backend-seeded sources while keeping each visitor's Local
Library in that browser instead of the shared Railway database. The backend
still needs `INKY_PUBLIC_READ_ONLY=1` so public visitors can read and browse
seeded sources without writing to the backend.

Public EPUB sends use the server optimizer through a temporary upload. The
optimized EPUB is streamed back to the browser for USB transfer, and the server
removes the temporary input/output files after the response. To keep small
Railway instances responsive, temporary public optimizations run one at a time
in a worker thread.

Recommended Railway variables for an open public instance:

```bash
INKY_DATA_DIR=/data
INKY_DATABASE_URL=sqlite:////data/inky.db
INKY_PUBLIC_READ_ONLY=1
VITE_INKY_APP_MODE=public
VITE_INKY_DICTIONARY_TOOLS=1
# Mayberry's public card ID goes in both fields.
INKY_MAYBERRY_USERNAME=234444593
INKY_MAYBERRY_PASSWORD=234444593
```

`VITE_` variables are baked into the React frontend during the Docker build. If
you change one in Railway, redeploy the service so Railway rebuilds the frontend
bundle.

Attach a Railway volume mounted at `/data` if you want the library database and
uploaded files to survive redeploys.

EPUB optimization and dictionary preparation share a one-at-a-time child-work
queue. This keeps Pillow, Cairo, and XML parser allocations out of the
web-server process and releases their memory as soon as a conversion finishes.
Set `INKY_OPTIMIZER_TIMEOUT_SECONDS` (60–3600; default 900) to limit an individual
conversion on a smaller service.

## Deploy On InstaPods

Create a **Python 3.12** pod and connect this repository. Configure these
commands in the Git deployment form:

```bash
# Install
pip install -r requirements.txt

# Build
python app.py --build

# Start
python app.py
```

The entry point downloads a pinned Node.js runtime into the pod cache, builds
the Vite frontend, then starts FastAPI on port `8000`.

Set these variables in the pod before deploying:

```bash
INKY_DATA_DIR=/home/instapod/inky-data
INKY_DATABASE_URL=sqlite:////home/instapod/inky-data/inky.db
INKY_PUBLIC_READ_ONLY=1
VITE_INKY_APP_MODE=public
VITE_INKY_DICTIONARY_TOOLS=1
```

The first startup downloads Node.js and runs `npm ci`, so it takes longer than
later restarts. It also downloads RARLAB's `unrar` utility into the pod cache
when neither `unar` nor `unrar` is already installed, so RAR dictionary
preparation works without needing root access to the Python image.

## Downloads and Dictionary Tools

The **Downloads** tab groups the public packages needed by CrossInk devices:

- **Reader Fonts** for book reading.
- **Dictionary Fonts**, which include IPA and other glyphs used in dictionary definitions.
- **Ready-made Dictionaries** in StarDict archive format.

Inky reads the available packages from the public [CrossInk assets repository](https://github.com/uxjulia/crossink-assets), using `fonts/cpfonts`, `fonts/dictionary-fonts`, and `dictionaries/English`, then proxies the selected download. No GitHub or R2 credentials are required for users.

**Languages** lists individual YAML downloads from the same GitHub asset repository.
Choose **Stable** or **Release candidate**, then **Download YAML** for the language
you want. Copy the file into `/.crossink/languages/` on your SD card and select
it in the reader's Language settings. No template upload or device connection is
needed to download a language. Missing translations fall back to English.

**Hyphenation** downloads one selected pack with its source and license notices.
The download catalog and every file come from GitHub; Inky does not use the
firmware's S3 download service. Language Tools is a separate editor and retains
its own template import/export functionality.

During the repository migration, Inky tries the new catalogs first and falls back to the previous repository names and folder paths if needed. ZIP downloads also retry the known locations if a package moves after its catalog was cached. At least one location must remain available; existing Inky installations need this update to use the fallbacks.

### Prepare UI Fallback Font

Under **Downloads → Fonts → Prepare UI Fallback Font**, upload one static regular `.ttf`
or `.otf` file up to **32 MiB**. Inky checks its format and style, repacks CFF
outline subroutines where applicable, verifies Unicode character and variation
coverage, and returns a ZIP with the family folder and installation instructions.
TrueType outlines are packaged unchanged. Original uploads are never modified.

This can help a large CFF font that will not load on a reader: repacking reduces
loading overhead even if the font becomes larger on disk. It preserves glyphs,
hints, layout features, names, and embedded notices. The result shows the original
and prepared font sizes and **character coverage preserved**; it does not claim
that device loading or appearance has been verified. A prepared font can still
exceed a reader's available memory. Variable fonts, collections, and bold or
italic files are not accepted as the required regular face.

Extract the ZIP and copy its family folder into `/.crossink/languages/fonts/`
on the SD card. Move any old regular font out of that family folder first; files
directly in `fonts` are ignored, and duplicate regular styles hide the family.
Exit USB Drive or eject the card, then select the folder through
**Settings → System → Device → UI Fallback Font**. Re-select it or restart after replacing
a font. This requires a supported PSRAM reader, such as Picco, Sticky, X4 Classic,
or X4 Pro. UI Fallback Font only adds characters missing from the built-in UI font; it does
not restyle supported text or change the reading font. Keep the original font's
license and attribution files with your copy.

The tool needs Inky's backend and works in desktop, self-hosted, and public
backend-backed builds. Preparation runs in a separate process with a default
180-second limit (`INKY_UI_FONT_PREPARE_TIMEOUT_SECONDS`, 10–900). Temporary files
are removed after the response finishes; no font is installed on a device.

### Dictionary Tools

Use **Dictionary Tools** to prepare a downloaded dictionary before installing it: upload the archive, download the prepared ZIP, and unzip its folder into `/.dictionaries` or `/dictionaries` on the device SD card. Enable this tool in backend-backed builds with:

```bash
VITE_INKY_DICTIONARY_TOOLS=1
```

`VITE_` variables are applied when the frontend is built, so rebuild or redeploy after changing this setting.

Only set `INKY_AUTH_USERNAME` and `INKY_AUTH_PASSWORD` for a private instance.

## Local Development

Install all frontend and backend dependencies:

```bash
# Required by backend SVG rasterization.
# Debian/Ubuntu/WSL: sudo apt-get install -y libcairo2
# macOS: brew install cairo

npm install
```

Run the API and frontend together with live reload:

```bash
npm run dev
```

Format supported frontend, desktop, config, and documentation files:

```bash
npm run format
```

Open:

```text
http://localhost:5173
```

### Local X4 Pro flash testing

`npm run dev` and `npm run desktop:dev` expose the ignored local file
`_test/firmware-x4-pro.bin` as the `local-x4-pro` X4 Pro pre-release in Flash
Tools. This is development-only and is not available in production builds or
deployments. To use another folder, set `INKY_DEV_FIRMWARE_DIR` before starting
the development command; a relative path is resolved from the project root.

To test public backend-backed mode locally:

```bash
INKY_PUBLIC_READ_ONLY=1 VITE_INKY_APP_MODE=public npm run dev
```

To test the static hosted browser mode locally:

```bash
VITE_INKY_APP_MODE=hosted npm run dev --prefix frontend
```

The root `postinstall` script installs the frontend packages and creates the
backend Python virtualenv at `backend/.venv`. The API runs on
`http://localhost:8001`, and Vite proxies `/api` to it.

## iOS App For Local Testing

The iOS target wraps the React frontend with Capacitor. When no Inky server URL
is configured, the iOS app runs in standalone mode: it stores local files on the
phone and sends them directly to a CrossInk device in File Transfer mode.

Open the iOS project:

```bash
npm run ios:open
```

To show the development-only Server button for testing against a LAN backend,
sync the iOS build with:

```bash
VITE_INKY_IOS_SERVER_SETTINGS=1 npm run ios:open
```

In Xcode, choose your personal Apple Account as the signing team, select your
iPhone, and run the app.

Standalone mode currently supports local file import and direct device sends.
Backend-backed catalog sources, RSS article conversion, WebDAV browsing, and
EPUB optimization still require the FastAPI backend.

To use the iOS app with a backend instead of standalone mode, start the backend
on your LAN:

```bash
npm run dev:api:lan
```

Find your Mac's Wi-Fi IP address:

```bash
ipconfig getifaddr en0
```

Then use the development Server button in the iOS app and set the Inky server
URL to:

```text
http://YOUR_MAC_IP:8000
```

The iOS build uses local-network HTTP so it can talk to CrossInk device transfer
endpoints and, optionally, a development backend.

## Desktop App

Run the desktop app in development:

```bash
npm run desktop:dev
```

This starts the Vite frontend, opens Electron, and launches the FastAPI backend
on a local loopback port. Desktop storage lives in the operating system app data
folder, separate from `backend/storage`.

Build an unpacked desktop app for local testing:

```bash
npm run desktop:pack
```

Build distributable installers/packages:

```bash
npm run desktop:dist
```

The desktop package includes the React build and a PyInstaller-built FastAPI
backend executable. Build releases on each target OS/architecture so compiled
Python dependencies match that platform.

## Device Send Flow

1. On the reader, open **File Transfer**.
2. For Wi-Fi, use **Join Network** or **Create Hotspot**, then put the shown
   host/IP in Inky's Device field.
3. For USB, connect the reader by cable and select **USB** in the Device panel.
4. Import an item, then send it from the Library panel.

Wi-Fi sends use CrossInk's HTTP `/upload` endpoint. USB sends use the browser
Web Serial API and the reader's `CMND` serial file-write protocol.

## USB Reading Sync

1. Install CrossInk firmware with **Sync Book** and **Sync Books** support for Inky.
2. Connect your reader by USB, outside USB Drive mode. Leave an EPUB open to
   sync it, or return to **Home** to choose other books.
3. Open **Reading Sync** in Inky and enter your CrossPoint Sync server, username,
   and password. Use the same account as your other readers.
4. Click **Sync Book** to sync the open EPUB. The reader saves its current page
   before syncing and reopens the book afterward. From **Home**, choose
   **One book** to pick an EPUB or XTC, or **All books** to sync the SD card.
   Select reading stats and clippings if you want to include them.
5. Smart Sync uses the furthest reading position. With Ask on Conflicts, choose
   **Use reader**, **Use server**, or **Skip book** in Inky. When the selected
   book has no local position, Inky can offer to restore it from the server.

USB bulk progress checks EPUBs with saved positions. The device's Wi-Fi bulk
sync can use the server's change feed. EPUB and XTC can both sync reading stats,
and EPUBs can sync clippings in both directions. Stats and clippings require
CrossPoint Sync's extension APIs.

Your computer needs internet; the reader does not need Wi-Fi or a sync account
configured on the device. If it has an account configured, use the same server
and username for stats so its pending sessions stay with the correct account.
Interrupted transfers can be retried without adding duplicate reading time or
clippings. Data is acknowledged on the reader only after the server confirms it.
The server address and username are remembered locally; the password is kept
only while Reading Sync is open. Custom servers must support KOSync and allow
requests from Inky's origin. USB access requires Inky desktop or a browser with
Web Serial support.

## Architecture Notes

- `backend/app/connectors.py` handles OPDS, WebDAV, and RSS/Atom browsing.
- `backend/app/article_epub.py` turns feed articles into simple EPUBs.
- `backend/app/optimizer/epubkit_pipeline/` is copied from
  `~/code/auto-epub-optimizer`.
- `backend/app/jobs.py` runs optimize/send work as API background jobs.
- The frontend treats local uploads as a virtual Local Library source; files
  saved from external sources are persisted by the backend library store.
- Desktop folder picks are modeled as Local Folder sources and can be browsed
  without copying their files into Local Library.
- SQLite is the default store, but `INKY_DATABASE_URL` is isolated so Postgres
  can replace it when multi-user auth becomes real.

## SD language editor

Open **Language Tools** (`#language-tools`) in any Inky mode to manually translate
CrossInk UI strings. The tab and direct links are available on every domain.

The editor fetches a single public, generated contract from
[the live CrossInk repository](https://raw.githubusercontent.com/uxjulia/CrossInk/main/docs/languages/template/language-template.json).
The start screen offers three paths: **Edit a CrossInk language** loads a
registered language's current translations, **Open a language file** imports a
local `.yaml` (button or drag and drop), and **Start a new language** begins from
English. The firmware version, source commit and compatibility checksums live
under the collapsed **Template source** section. Selecting **English (EN)** opens
the loaded template's English strings as **English (custom)** (`EN-CUSTOM`), ready
to edit and export. The reader reserves `EN` for built-in English, so select your
custom language on the reader to use the edited wording. Spanish, French and
other registered languages use normalized translations from the exact catalog
snapshot; missing or unsafe source entries remain empty and use English.
Existing translations are fetched only from checksum-named files relative to the
public catalog. Their source commit, version, English/keyset hashes and language
identity must match before loading. Failures preserve your draft and offer retry.
Older catalogs without translation descriptors remain usable for creating custom
languages and importing local files, and explicitly show existing translations as
unavailable. Translation text is processed only in the browser; no translation service or
backend upload is used.

Under **Template source**, choose **Load latest RC template** to use the newest
public release candidate with a language bundle. Inky loads its template and
matching translations together, and asks before replacing an existing draft.
This option needs desktop Inky or a connected Inky server to fetch GitHub release
downloads. **Reload latest template** switches back to the configured default
source. Neither option changes the firmware installed on your reader.

To test against another host, set `VITE_INKY_LANGUAGE_TEMPLATE_URL` in the repo-root
`.env` or `.env.local`, then restart `npm run dev`:

```dotenv
VITE_INKY_LANGUAGE_TEMPLATE_URL=https://raw.githubusercontent.com/uxjulia/CrossInk/main/docs/languages/template/language-template.json
```

Leave it blank to use the GitHub URL above. Host the complete generated bundle,
including `translations/<sha256>.yaml` relative to the JSON URL. For S3, the JSON
and YAML objects must be publicly readable, and the bucket CORS configuration must
allow `GET` from your local app origin (normally `http://localhost:5173`). Use
**Reload latest template** to fetch from the configured host; **Use included
template (dev)** continues to load bundled fixtures. This is a public frontend
setting: do not include credentials. Built apps need to be rebuilt after changing
it.

The public bundle is available only after the coordinated CrossInk publication
workflow updates that generated path. It is currently unpublished for this local
MVP. A failed request is shown explicitly, with **Reload latest template** and **Load template file**
options. Development builds also offer **Use included template (dev)**; this
button and bundled snapshot are excluded from production builds. The snapshot was generated from local
CrossInk `test/languages` commit
`9482c32b88436ce3c0284aa8595000081ccaaebd`, is labeled unpublished, and is a
local integration aid rather than a claim about current public firmware. Load a
matching release's generated `language-template.json` when translating for other
firmware. Replacing a loaded template clears the draft only after explicit choice.

The editor shows English beside each translation, with search and **All /
Untranslated / Changed / Needs fixing** filters. **Language details** (code, native
name, direction, keyboard) opens automatically for new languages. **Download for SD
card** checks the file first and, if anything needs fixing, lists the problems and
filters to the affected strings. Copy the resulting lowercase `.yaml` file to
`/.crossink/languages/` on the reader SD card, then select it in
**Settings → System → Device → Language**. Empty fields are omitted and use
English. The UI preserves all existing `STR_` IDs; key renaming or regrouping is
future work. Translation does not add font glyphs, CJK coverage, shaping rules or
keyboard layouts.

Imports accept CrossInk flat double-quoted YAML, with only `\"`, `\\`, `\n` and
`\t` escapes. Duplicate and unsupported keys, misplaced metadata, invalid UTF-8,
source/line/cache limits and unsafe printf contracts block import/export. The
editor applies stricter checks than the firmware's unknown-key and unsafe-format
fallback so a mistake is visible before download. Exports record keyset and
English-source checksums. Files with conflicting provenance require their
matching template; older files without provenance are checked against the loaded
key and format contracts. Edits survive switching Inky tools in the same page;
download them before closing or reloading the browser. They are not saved to a
server or browser storage.

Local checks:

```sh
npm run test:languages
npm run build
```

The focused test uses the actual TypeScript parser/serializer and emits
`/tmp/inky-language-export.yaml` for the CrossInk production parser and simulator
integration harness. To refresh the fixture after a coordinated source update,
run CrossInk's template generator and copy its JSON, companion English YAML and
`translations/` directory into `frontend/src/fixtures/`; preserve their provenance
and checksums together. The development fixture module is excluded from
production bundles. Untouched starter translations switch directly; replacing
edited text requires an explicit choice. Downloads include template provenance.

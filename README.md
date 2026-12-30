# Inky

Inky is a self-hosted companion app for [CrossInk](https://github.com/uxjulia/CrossInk) e-readers. It collects books and articles, prepares them for an e-ink display, and sends them to a reader over Wi-Fi or USB.

> Inky is under active development. Back up your library before upgrading and review the changelog when moving between versions.

## Features

- Browse OPDS catalogs, WebDAV libraries, and RSS/Atom feeds.
- Import EPUBs and turn feed articles into EPUBs.
- Optimize EPUB images, CSS, typography, locations, and reference-page data for CrossInk devices.
- Send EPUB, TXT, XTC, XTCH, BMP, and PNG files to a reader.
- Transfer over the local network or through Web Serial in Chrome and Edge.
- Sync reading progress, stats, and clippings over USB with CrossPoint Sync.
- Download CrossInk fonts and dictionaries.
- Prepare StarDict archives and UI fallback fonts for installation on a reader.
- Edit menu translations in Language Tools and download language and hyphenation packs.
- Download and flash firmware for Xteink, Sticky, BOOX Picco, and EEGO A4 readers.
- Scan a host folder as a read-only Local Library.

To run Inky in the cloud, see [Deploy On InstaPods](#deploy-on-instapods).

## Self-host with Docker

### Requirements

- Docker Engine with Docker Compose v2, or Docker Desktop
- A CrossInk reader for device transfers

Copy the example configuration and start Inky:

```bash
cp .env.example .env
docker compose up --build -d
```

Open [http://localhost:8000](http://localhost:8000). Docker keeps the API inside the Compose network and routes browser requests through the web service.

Stop Inky with:

```bash
docker compose down
```

Library metadata and managed files live in the `inky-data` Docker volume, so a normal `docker compose down` does not delete them. Do not add `--volumes` unless you intend to remove that data.

## Self-host without Docker

This runs the React frontend and FastAPI server directly on the host. It is the recommended path when you already manage Python and Node.js on the server.

### Requirements

- Node.js 22 or later with npm
- Python 3.12
- Cairo, required for SVG rasterization
- `unar`, required only for RAR-packaged dictionaries

Install the native packages before installing Inky:

```bash
# macOS
brew install cairo unar

# Debian or Ubuntu
sudo apt-get install -y libcairo2 unar
```

Create the configuration, install dependencies, build the browser app, and start the server:

```bash
cp .env.example .env
npm install
npm run build
npm run start
```

Open [http://localhost:8000](http://localhost:8000). `npm run start` serves the built frontend and API from the same address. By default it stores Inky data in `backend/storage/`; set `INKY_DATA_DIR` and `INKY_DATABASE_URL` in `.env` to place persistent data elsewhere.

For a LAN server, keep `INKY_HOST=0.0.0.0` and set `INKY_PORT` to the port you want to expose. Put Inky behind HTTPS or a VPN before making it reachable from outside your trusted network.

## Configuration

Edit `.env` before starting either deployment. These are the main options:

| Variable                   | Default                               | Used by     | Purpose                                                                                            |
| -------------------------- | ------------------------------------- | ----------- | -------------------------------------------------------------------------------------------------- |
| `INKY_DATABASE_URL`        | `sqlite:///./backend/storage/inky.db` | Direct host | The SQLite file that remembers your sources, library entries, and jobs.                            |
| `INKY_DATA_DIR`            | `./backend/storage`                   | Direct host | Where Inky saves uploaded books, optimized EPUBs, and prepared dictionaries.                       |
| `INKY_MOUNTED_LIBRARY_DIR` | empty (or `./library` for Docker)     | Both        | Read-only folder of books to show in Local Library.                                                |
| `INKY_HOST`                | `0.0.0.0`                             | Direct host | Network address the server listens on. Keep `0.0.0.0` to open Inky from other devices on your LAN. |
| `INKY_PORT`                | `8000`                                | Both        | Port to open in your browser. Docker maps it to the web service automatically.                     |
| `INKY_AUTH_USERNAME`       | empty                                 | Both        | Username for the optional sign-in prompt.                                                          |
| `INKY_AUTH_PASSWORD`       | empty                                 | Both        | Password for the optional sign-in prompt.                                                          |
| `INKY_AUTH_REALM`          | `Inky`                                | Both        | Name shown by the browser's sign-in prompt.                                                        |

Note: `Both` in the table above means the variable is used by a Direct Host (without Docker) and by Docker installations.

Set both authentication values to enable sign-in:

```bash
INKY_AUTH_USERNAME=your-user
INKY_AUTH_PASSWORD=choose-a-long-unique-password
```

Basic Auth is suitable for a trusted private network. Put Inky behind HTTPS or a VPN before making it reachable from outside your LAN.

To show an existing book folder (like your Calibre library), set the following environment variable:

```bash
INKY_MOUNTED_LIBRARY_DIR=/path/to/books
```

When using Docker Compose, this is the host path that Docker mounts at `/library`; leave it blank to use `./library`. The Local Library folder is always read-only. Inky can scan and send supported files from it, but cannot rename, replace, or delete the originals.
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

Run Inky on one [InstaPods Python pod](https://docs.instapods.com/presets/python).
The default setup works like [inky.crossink.dev](https://inky.crossink.dev).
Anyone with the URL can browse the built-in sources and optimize EPUBs.
Each visitor's library stays in their browser. The server processes EPUBs
temporarily and deletes the working files after returning the optimized copy.

1. Create a **Python 3.12** pod. We recommend the **Build** plan (2 GB RAM)
   for the frontend build and EPUB processing.
2. Connect `https://github.com/uxjulia/inky-self-hosted` in Git deployment.
   Select the `main` branch and leave the subdirectory blank.
3. Enter these commands and deploy. No environment variables are required
   for the public version.

   | Step    | Command                           |
   | ------- | --------------------------------- |
   | Install | `pip install -r requirements.txt` |
   | Build   | `python app.py --build`           |
   | Start   | `python app.py`                   |

4. Open the pod's HTTPS URL. To check the server, open `/api/health` on
   the same domain and look for `{"ok":true}`.

The first build downloads Node.js and runs `npm ci` in `frontend/`. FastAPI
serves the web app and API on port 8000. SQLite and working files live in
`/home/instapod/inky-data`, outside the deployed code. No Docker or separate
database service is needed.

**For a private library**, set these [pod environment variables](https://docs.instapods.com/guides/environment-variables)
before deploying. Replace both sign-in values with your own. Changing modes
rebuilds the frontend, so the next startup may take longer.

```dotenv
VITE_INKY_APP_MODE=self-hosted
INKY_AUTH_USERNAME=your-username
INKY_AUTH_PASSWORD=your-long-unique-password
```

Private mode requires sign-in and stores your sources and books in
`/home/instapod/inky-private`. Keep private and public data directories separate
if you override the defaults. Use USB or download the prepared files for your
SD card. A cloud pod normally cannot reach a reader on your home Wi-Fi.

For **SVG image conversion**, install Cairo if the pod lacks it.
Run `sudo apt-get update && sudo apt-get install -y libcairo2` in the
[web terminal](https://docs.instapods.com/dashboard/web-terminal) and restart
the app.

For **RAR dictionaries** on Linux x64, Inky downloads and caches RARLAB's
`unrar` if needed. If that download fails or you use ARM64, install
`unar` with `sudo apt-get install -y unar` and restart the app.

### Normalize Body Text Size

This setting is on by default for every device. Turn it off in **EPUB Optimizer Settings**
to keep publisher sizing. Inky respects saved choices. When enabled, ordinary paragraphs
inherit the book’s body text size instead of using their own publisher sizing.
It leaves shared stylesheets alone and skips recognizable captions, notes,
verse, and other special formatting. Short dialogue follows longer paragraphs in the
same container when their class and inline style match. Other short paragraphs
keep their original sizing. If a publisher wraps most prose paragraphs in the
same styled span, Inky adjusts that span too. This changes only the optimized copy.
Inky records your choice in the EPUB so compatible CrossInk readers can respect it
without measuring the book again.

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
2. For Wi-Fi, choose **Join Network** so the reader and Inky server are on the same network, then enter the address shown by the reader in Inky's Device panel.
3. For USB, connect the reader by cable, choose **USB**, and select the device when the browser asks. Web Serial requires desktop Chrome or Edge.
4. Add or import a file, then choose **Send**.

Wi-Fi transfers use the reader's local HTTP upload endpoint. USB transfers use CrossInk's serial file-transfer protocol. A successful build or connection test does not replace testing transfers on physical hardware.

> **Hotspot mode:** Choose **Create Hotspot** only when the Inky server itself can reach the reader's hotspot, such as when Inky runs locally on the same computer. A typical server on your home network cannot reach a reader hotspot without losing its LAN connection; use **Join Network** or USB instead.

## USB Reading Sync

1. Install CrossInk firmware with **Sync Book** and **Sync Books** support for Inky.
2. Connect your reader by USB, outside USB Drive mode. Leave an EPUB open to
   sync it, or return to **Home** to choose other books.
3. Open **More tools → Reading Sync** in Inky and enter your CrossPoint Sync server, username,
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

Inky uses your computer's internet connection, so the reader can stay offline.
If the reader already has a sync account configured, use the same server and
username in Inky so pending reading sessions sync to the correct account.
Interrupted transfers can be retried without adding duplicate reading time or
clippings. Data is acknowledged on the reader only after the server confirms it.
Inky stores the server address and username locally and keeps the password in
memory while Reading Sync is open. Custom servers must support KOSync and allow
requests from Inky's origin. Use a browser with Web Serial support, such as
desktop Chrome or Edge.

## Downloads and Dictionary Tools

The **Downloads** tab groups the public packages needed by CrossInk devices:

- **Reader Fonts** for book reading.
- **Dictionary Fonts**, which include IPA and other glyphs used in dictionary definitions.
- **Ready-made Dictionaries** in StarDict archive format.
- **Languages** as individual translation YAML files.
- **Hyphenation** packs with their sources and license notices.
- **UI Fonts** preparation for static regular TTF/OTF fonts.

Inky reads the available packages from the public [CrossInk assets repository](https://github.com/uxjulia/crossink-assets), using `fonts/cpfonts`, `fonts/dictionary-fonts`, and `dictionaries/English`, then proxies the selected download. No GitHub or R2 credentials are required for users.

During the repository migration, Inky tries the new catalogs first and falls back to the previous repository names and folder paths if needed. ZIP downloads also retry the known locations if a package moves after its catalog was cached. At least one location must remain available; existing Inky installations need this update to use the fallbacks.

Install language YAML files in `/.crossink/languages/` and hyphenation packs in `/.crossink/hyphenation/`. See [Language and hyphenation downloads](docs/download-assets.md) for steps and verification details.

Copy prepared UI fallback font folders into `/.crossink/languages/fonts/` and select the family under **Settings → System → Device → UI Fallback Font**.

Use **More tools → Language Tools** to edit an existing translation or create a custom language from the English template. Self-hosted Inky loads the template and matching translations from the latest stable CrossInk release by default. **Load latest RC template** appears only when a newer public release candidate includes a language bundle. Standalone mode uses the public CrossInk template catalog. Inky asks before replacing a draft. Loading a template leaves the reader’s firmware unchanged.

To use a custom template, set `VITE_INKY_LANGUAGE_TEMPLATE_URL` at build time to the public JSON URL and host the matching `translations/<sha256>.yaml` files relative to it. If loading fails, retry or choose **Load template file**.

Use **More tools → Dictionary Tools** to prepare a downloaded dictionary before installing it: upload the archive, download the prepared ZIP, and unzip its folder into `/.dictionaries` or `/dictionaries` on the device SD card.

## Local Development

After `npm install`, start the Vite frontend and FastAPI backend together:

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173). Vite proxies `/api` to the backend at `http://localhost:8001`.

Useful checks:

```bash
npm run build
npm run test:api-errors
npm run test:assets
npm run test:languages
npm run test:serial
npm run test:sync
npm run format:check
git diff --check
```

## Project Structure

- `frontend/src` contains the React/Vite interface and browser transfer code.
- `backend/app` contains the FastAPI API, connectors, library, jobs, and EPUB optimizer.
- `scripts/dev.mjs` starts the local frontend and backend development servers.
- `docker-compose.yml`, `backend/Dockerfile`, and `frontend/Dockerfile` define the optional Docker deployment.

## License

Inky is licensed under the [GNU General Public License v3.0](LICENSE).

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

## Send Files to a Reader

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

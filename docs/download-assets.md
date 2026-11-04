# Language and hyphenation downloads

Inky downloads languages and hyphenation packs from the public
[`uxjulia/crossink-assets`](https://github.com/uxjulia/crossink-assets) repository.
It does not use the firmware's S3 download service.

## Languages

The Languages section loads its list automatically. Choose **Stable** or
**Release candidate**, then click **Download YAML** beside a language. Inky
saves that individual file, for example `DE.yaml`; there is no combined-language
ZIP or template-selection step.

Copy the file to `/.crosspoint/languages/` on the reader's SD card and choose it
in **Settings > System > Device > Language**. Downloading a file does not change
the device's language. Missing or newer menu text falls back to English.

Language Tools is a separate translation editor and retains its template
import/export features. Those features are not required for Downloads.

## Hyphenation

Hyphenation offers the same Stable and Release candidate channels. English is
built in; the nine external packs are listed separately.

**Download** fetches and verifies one pack with its original sources and license
notices. **Save ZIP** saves that selected pack's archive. Extract it, copy only
`hyph-<code>.cphyph` to `/.crosspoint/hyphenation/`, then select **Install** in the
reader's Hyphenation Packs settings. Keep the complete archive when sharing a
pack. Inky does not execute or automatically extract downloaded sources.

The book's language chooses its hyphenation pack independently of the menu
language. PT/PT2 menu languages remain distinct from EPUB `pt`.

## GitHub publication and file layout

When a firmware RC prerelease or stable GitHub release is published, the firmware
repository's **Publish language download assets** workflow exports individual
files using `scripts/export_github_language_assets.py` and commits them to
`crossink-assets/main/assets/`. Draft releases do not publish assets.

The GitHub job uses the existing `RELEASE_PAT` secret, which must have contents
write access to `uxjulia/crossink-assets`. The separate S3 job publishes device
assets with its AWS role. GitHub publication does not change fonts or dictionaries.

Backend and frontend use this fixed root:

```text
https://raw.githubusercontent.com/uxjulia/crossink-assets/main/assets/
```

Paths beneath it:

- Lists: `catalogs/<stable|rc>/<translation|hyphenation>.json`.
- Frozen list: `snapshots/<revision>/catalogs/<channel>/<kind>.json`.
- Individual YAML: `snapshots/<revision>/translation/<sha256>.yaml`.
- Individual pack: `snapshots/<revision>/hyphenation/<sha256>.cphyph`.
- Source/license indexes: `snapshots/<revision>/notices.json` and `sources.json`.

GitHub's translation list advances to the latest files for each channel.
Older immutable snapshots remain available. Firmware compatibility-scoped S3
catalogs are managed separately and do not restrict manual YAML downloads.

## Verification and saving

The backend rechecks the selected channel list before each download and requires
its frozen copy to have the same digest. It validates the selected file's size
and SHA-256 and verifies every referenced source/license file. YAML downloads
also check UTF-8 and language/source metadata without fetching an editor template.
Hyphenation packs pass header, CRC and trie validation. The browser verifies the
received bytes again before saving.

Empty catalogs show an empty list. Invalid files, interrupted transfers, changed
catalogs and missing companions fail without saving. A changed list requires a
refresh. Cancellation stops an active request; hyphenation can also be cancelled
before Save ZIP.

Catalogs are limited to 8 KiB and individual payloads to 256 KiB. Source/license
files have a separate 2 MiB per-file limit, 16 references per index entry and an
8 MiB combined reference budget. The backend has a 120-second verification
limit. The frontend builds a bounded portable ZIP for the selected hyphenation
pack; it preserves the original pack and declared source/notice bytes.

The browser or OS chooses the download location and handles existing filenames.
Inky cannot inspect existing SD files or confirm installation. Keep a backup
before replacing edited files. Automated browser tests do not establish native
Electron overwrite-dialog behavior or physical reader installation.

## Checks

```sh
npm run build
npm run test:assets
npm run test:languages
```

For a complete producer-to-Inky check, first export local test assets from the
firmware repository for both channels:

```sh
python3 scripts/export_github_language_assets.py --output /tmp/github-assets --channel stable
python3 scripts/export_github_language_assets.py --output /tmp/github-assets --channel rc
```

Then, in Inky:

```sh
backend/.venv/bin/python scripts/test-github-asset-downloads.py --assets-root /tmp/github-assets --bundle-output /tmp/inky-bundles
INKY_GITHUB_ASSET_ROOT=/tmp/github-assets INKY_GITHUB_BUNDLES=/tmp/inky-bundles npm run test:assets
```

Start the built frontend preview on localhost:5187 and run the rendered checks:

```sh
INKY_ASSET_ROOT=/tmp/github-assets INKY_ASSET_BUNDLES=/tmp/inky-bundles npm run test:assets:ui
```

`INKY_PLAYWRIGHT_MODULE` and `INKY_BROWSER_EXECUTABLE` select already installed
browser tools. `INKY_UI_URL` and `INKY_UI_OUTPUT` select the preview URL and
screenshot directory. These tests use actual exported files with local mocked
HTTP transport; they do not publish a release or change S3.

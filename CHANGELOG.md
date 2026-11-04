# Changelog

## [Unreleased]

### Added

- Browser-local CrossInk SD language editor with automatic versioned English template and existing-translation loading, import, validation and YAML downloads.

- Self-hosted companion app for CrossInk devices with OPDS, WebDAV, RSS/Atom, local uploads, and local library browsing.
- React/Vite frontend, FastAPI backend, SQLite storage, and Docker Compose development/deployment flow.
- Desktop Electron app with a PyInstaller-packaged FastAPI backend.
- EPUB optimization pipeline for X3/X4 screen targets before sending to a device.
- File sending to CrossInk devices on the same local network through `File Transfer > Join a Network` or `File Transfer > Create Hotspot`
- Local folder import for desktop users, including EPUB, TXT, XTC, XTCH, BMP, and PNG files.
- Basic Auth support for self-hosted installs.
- In-app help page covering sources, local library, device setup, and send behavior.
- Help content explaining CrossInk-specific EPUB enhancements such as stable locations and reference pages.
- EPUB optimizer setting for customizing how many words count as one generated reference page.

### Changed

- EPUB optimization now tree-shakes unused CSS rules and removes unreachable stylesheet files.
- EPUB optimization now rasterizes SVG image resources to JPEG so CrossInk can display more dividers and artwork.

### Fixed

- EPUB optimization now preserves curly quotation marks and apostrophes by default.

# Topbar Lyrics (`topbar-lyrics@local`)

[![GNOME Shell](https://img.shields.io/badge/GNOME%20Shell-49%20|%2050%20|%2051-blue)](https://extensions.gnome.org/)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

A native GNOME Shell 49–51 extension that shows time-synced lyrics directly in the GNOME top bar (no floating pill / dynamic-island chrome), backed by MPRIS over D-Bus, local `.lrc` / `lyclib.yaml` files, [LRCLIB](https://lrclib.net), and NetEase Cloud Music.

## Features

- **Clean top bar lyrics**: Displays only the active lyric line (plus an optional subtle playback icon) directly in the GNOME top bar (`left`, `center`, or `right` panel section).
- **CJK-friendly typography**: Independently tune top bar font size, popover font size, font weight (e.g. `400` Regular instead of bold), character spacing, and optional custom font family in **Preferences → Top Bar → Typography**.
- **Instrumental break toggle**: `Show Instrumental Breaks` is off by default so premature empty or interlude LRC markers don't wipe out the current lyric mid-phrase.
- **Simplified Chinese conversion**: Automatically converts Traditional Chinese lyrics and track metadata to Simplified Chinese (toggleable in **Preferences → Top Bar → Behavior**).
- **Click popover & quick controls**:
  - **Left-click** the top bar lyric for full scrollable lyrics, click-to-seek on any line, Play/Pause/Prev/Next buttons, player switcher, and `-0.25s` / `0` / `+0.25s` live sync offset nudging.
  - **Middle-click** the top bar lyric to Play/Pause without opening the menu.
- **Accurate MPRIS timing**: Queries live D-Bus `Position` on track changes, seeks, and periodic resyncs, interpolating playback time smoothly between ticks.
- **Layered lyric lookup**:
  1. Sidecar `.lrc` / `.yaml` / `.yml` next to local `file://` audio tracks
  2. `~/.lrc` (checked automatically) and any custom local lyrics folder configured in Preferences, supporting `.lrc` files and `lyclib.yaml` files (matched by filename or YAML `metadata`)
  3. On-disk cache (`~/.cache/topbar-lyrics/`)
  4. Online lookup via LRCLIB and NetEase Cloud Music (`Auto` mode automatically falls back to NetEase if a CJK track returns missing or English-only lyrics from LRCLIB)

## Installation

### From Source

```bash
git clone https://github.com/reactwindd/topbar-lyrics.git
cd topbar-lyrics
chmod +x scripts/install.sh
./scripts/install.sh
```

On Wayland, log out and log back in so GNOME Shell discovers the newly installed extension, then enable it:

```bash
gnome-extensions enable topbar-lyrics@local
```

### Build Extension Bundle & Verify SHA-256

To build `dist/topbar-lyrics@local.shell-extension.zip` without installing and print its SHA-256 checksum:

```bash
./scripts/install.sh --pack-only
```

## Local Lyrics (`~/.lrc`)

Drop `.lrc` or `lyclib.yaml` files into `~/.lrc` (or set a custom folder in **Preferences → Lyrics & Players**).

- `.lrc` files match `<Artist> - <Title>.lrc` or `<Title>.lrc` (including Traditional/Simplified variants).
- `lyclib.yaml` / `.yaml` files can use any filename and are matched automatically using their `metadata` (`title`, `album`, `artist`, `duration_ms`).

## Development & Testing

Run the unit tests under GJS:

```bash
gjs -m tests/test_lrc_parser.js
```

Test inside an isolated nested GNOME Shell Wayland session without logging out:

```bash
dbus-run-session -- gnome-shell --devkit
```

## License

This project is licensed under the **GNU General Public License v3.0 or later** ([GPL-3.0-or-later](LICENSE)).

The zero-dependency Traditional-to-Simplified mapping in [`src/zhConvert.js`](src/zhConvert.js) was derived from OpenCC `tw2s` dictionary data (Apache-2.0).

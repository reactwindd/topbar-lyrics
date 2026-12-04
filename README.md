# Topbar Lyrics (`topbar-lyrics@local`)

A native GNOME Shell 49–51 extension that shows time-synced lyrics directly in the GNOME top bar (no floating pill / dynamic-island chrome), backed by MPRIS over D-Bus, local `.lrc` files, LRCLIB, and NetEase Cloud Music.

## Features

- **Clean top bar lyrics**: Displays only the active lyric line (and optional subtle music icon) directly in the GNOME top bar.
- **Typography controls (CJK-friendly)**: Independently tune top bar font size, popover font size, font weight (e.g. `400` Regular instead of bold), character spacing, and optional custom font family in Preferences (`Top Bar` → `Typography`).
- **Instrumental break toggle**: Toggle `Show Instrumental Breaks` on/off in Preferences or the top bar popover (off by default so premature empty/interlude LRC markers don't wipe out the current lyric line mid-phrase).
- **Simplified Chinese conversion**: Automatically converts Traditional Chinese lyrics and track titles into Simplified Chinese (toggleable in **Preferences → Top Bar → Behavior**).
- **Click popover**: Left-click the top bar lyric for full scrollable lyrics, click-to-seek on any lyric line, Play/Pause/Prev/Next controls, player switcher, and quick sync offset nudging (`-0.25s` / `0` / `+0.25s`).
- **Middle-click shortcut**: Middle-click the top bar lyric text to Play/Pause without opening the popover.
- **MPRIS position interpolation**: Queries live D-Bus `Position` on track changes, seeks, and periodic resyncs, interpolating smoothly between ticks.
- **Local & online lyrics**:
  1. Sidecar `.lrc` / `.yaml` next to local `file://` audio tracks
  2. `~/.lrc` (checked automatically) and any custom local lyrics folder in Preferences, supporting both `.lrc` and `lyclib.yaml` / `.yaml` files (matched by filename or YAML metadata)
  3. On-disk cache (`~/.cache/topbar-lyrics/`)
  4. Online lookup via [LRCLIB](https://lrclib.net) and NetEase Cloud Music (`Auto` mode automatically falls back to NetEase if a CJK track returns missing or English-only lyrics from LRCLIB, or you can choose `NetEase First` in **Preferences → Lyrics & Players**)

## Build & Install Locally

No `extensions.gnome.org` review is needed for personal use:

```bash
chmod +x scripts/install.sh
./scripts/install.sh
```

Then log out and back in on Wayland so GNOME Shell discovers the newly installed extension, and enable it:

```bash
gnome-extensions enable topbar-lyrics@local
```

### Testing on Wayland Without Logging Out

On GNOME Shell 51 Wayland, you can launch an isolated nested shell dev session:

```bash
dbus-run-session -- gnome-shell --devkit
```

## Run Unit Tests

```bash
gjs -m tests/test_lrc_parser.js
```

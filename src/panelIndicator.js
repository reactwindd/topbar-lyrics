import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import {
    findActiveLineIndex,
    formatTimeMs,
    getDisplayLines,
} from './lrcParser.js';
import {toSimplifiedChinese} from './zhConvert.js';

const LYRIC_TICK_INTERVAL_MS = 150;

export const TopbarLyricsIndicator = GObject.registerClass(
class TopbarLyricsIndicator extends PanelMenu.Button {
    _init(extension, settings, mpris, lyricsProvider) {
        super._init(0.5, 'Topbar Lyrics', false);

        this._extension = extension;
        this._settings = settings;
        this._mpris = mpris;
        this._lyricsProvider = lyricsProvider;

        // Disable PanelMenu.Button's whole-button click gesture so optional inline
        // control buttons can handle clicks independently without opening the menu.
        this._clickGesture?.set_enabled(false);

        this._currentTrackKey = '';
        this._lyricsState = {
            status: 'none',
            lines: [],
            offsetMs: 0,
            plainLyrics: '',
            source: 'none',
        };
        this._displayLines = [];
        this._loading = false;
        this._activeLineIndex = -1;
        this._lastBarText = '';
        this._tickTimerId = 0;
        this._scrollIdleId = 0;
        this._fetchCancellable = null;
        this._fetchGeneration = 0;
        this._lineRows = [];

        this._buildTopbarUi();
        this._buildPopupMenu();
        this._connectSignals();

        this._applyAppearanceSettings();
        this._onActiveStateChanged();
    }

    _buildTopbarUi() {
        this._rootBox = new St.BoxLayout({
            style_class: 'topbar-lyrics-container',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this._rootBox);

        this._prevButton = this._createInlineButton('media-skip-backward-symbolic', 'Previous track', () => {
            this._mpris.activePlayer?.previous();
        });
        this._rootBox.add_child(this._prevButton);

        this._lyricBox = new St.BoxLayout({
            style_class: 'topbar-lyrics-box',
            reactive: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._rootBox.add_child(this._lyricBox);

        const lyricClick = new Clutter.ClickGesture();
        lyricClick.set_recognize_on_press(true);
        lyricClick.connect('recognize', gesture => {
            if (gesture.get_button() === Clutter.BUTTON_MIDDLE) {
                this._mpris.activePlayer?.playPause();
                return;
            }
            this.menu?.toggle();
        });
        this._lyricBox.add_action(lyricClick);

        this._statusIcon = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            style_class: 'system-status-icon topbar-lyrics-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._lyricBox.add_child(this._statusIcon);

        this._lyricLabel = new St.Label({
            text: '',
            style_class: 'topbar-lyrics-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._lyricLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._lyricBox.add_child(this._lyricLabel);

        this._playPauseButton = this._createInlineButton('media-playback-start-symbolic', 'Play or pause', () => {
            this._mpris.activePlayer?.playPause();
        });
        this._rootBox.add_child(this._playPauseButton);

        this._nextButton = this._createInlineButton('media-skip-forward-symbolic', 'Next track', () => {
            this._mpris.activePlayer?.next();
        });
        this._rootBox.add_child(this._nextButton);
    }

    _createInlineButton(iconName, accessibleName, onClick) {
        const btn = new St.Button({
            style_class: 'topbar-lyrics-inline-btn',
            can_focus: true,
            accessible_name: accessibleName,
            y_align: Clutter.ActorAlign.CENTER,
            child: new St.Icon({
                icon_name: iconName,
                style_class: 'system-status-icon',
            }),
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _buildPopupMenu() {
        this.menu.actor.add_style_class_name('topbar-lyrics-menu');

        // Header item: track info + raise player button
        const headerItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        const headerRow = new St.BoxLayout({
            style_class: 'topbar-lyrics-header',
            x_expand: true,
        });
        const headerTextBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });

        this._menuTitleLabel = new St.Label({
            text: 'No active player',
            style_class: 'topbar-lyrics-menu-title',
        });
        this._menuTitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._menuSubtitleLabel = new St.Label({
            text: '',
            style_class: 'topbar-lyrics-menu-subtitle',
        });
        this._menuSubtitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;

        this._menuSourceLabel = new St.Label({
            text: '',
            style_class: 'topbar-lyrics-menu-source',
        });

        headerTextBox.add_child(this._menuTitleLabel);
        headerTextBox.add_child(this._menuSubtitleLabel);
        headerTextBox.add_child(this._menuSourceLabel);

        this._raiseButton = new St.Button({
            style_class: 'button topbar-lyrics-icon-btn',
            accessible_name: 'Focus media player window',
            y_align: Clutter.ActorAlign.START,
            child: new St.Icon({
                icon_name: 'external-link-symbolic',
                icon_size: 16,
            }),
        });
        this._raiseButton.connect('clicked', () => {
            this._mpris.activePlayer?.raise();
            this.menu.close();
        });

        headerRow.add_child(headerTextBox);
        headerRow.add_child(this._raiseButton);
        headerItem.add_child(headerRow);
        this.menu.addMenuItem(headerItem);

        // Playback + sync offset controls
        const controlsItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        const controlsRow = new St.BoxLayout({
            style_class: 'topbar-lyrics-controls-row',
            x_expand: true,
        });

        this._menuPrevBtn = this._createMenuIconButton('media-skip-backward-symbolic', 'Previous', () => {
            this._mpris.activePlayer?.previous();
        });
        this._menuPlayBtn = this._createMenuIconButton('media-playback-start-symbolic', 'Play or pause', () => {
            this._mpris.activePlayer?.playPause();
        });
        this._menuNextBtn = this._createMenuIconButton('media-skip-forward-symbolic', 'Next', () => {
            this._mpris.activePlayer?.next();
        });

        const transportBox = new St.BoxLayout({
            style_class: 'topbar-lyrics-transport-box',
        });
        transportBox.add_child(this._menuPrevBtn);
        transportBox.add_child(this._menuPlayBtn);
        transportBox.add_child(this._menuNextBtn);

        const spacer = new St.Widget({x_expand: true});

        const offsetBox = new St.BoxLayout({
            style_class: 'topbar-lyrics-offset-box',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const offsetMinusBtn = new St.Button({
            style_class: 'button topbar-lyrics-offset-btn',
            label: '-0.25s',
            accessible_name: 'Delay lyrics by 250ms',
        });
        offsetMinusBtn.connect('clicked', () => this._nudgeOffset(-250));

        this._offsetResetBtn = new St.Button({
            style_class: 'button topbar-lyrics-offset-value',
            label: '0.00s',
            accessible_name: 'Reset lyric sync offset',
        });
        this._offsetResetBtn.connect('clicked', () => {
            this._settings.set_int('lyric-offset-ms', 0);
        });

        const offsetPlusBtn = new St.Button({
            style_class: 'button topbar-lyrics-offset-btn',
            label: '+0.25s',
            accessible_name: 'Advance lyrics by 250ms',
        });
        offsetPlusBtn.connect('clicked', () => this._nudgeOffset(250));

        offsetBox.add_child(offsetMinusBtn);
        offsetBox.add_child(this._offsetResetBtn);
        offsetBox.add_child(offsetPlusBtn);

        controlsRow.add_child(transportBox);
        controlsRow.add_child(spacer);
        controlsRow.add_child(offsetBox);
        controlsItem.add_child(controlsRow);
        this.menu.addMenuItem(controlsItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Scrollable full-lyrics panel
        const lyricsItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        this._lyricsListBox = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'topbar-lyrics-list',
            x_expand: true,
        });
        this._lyricsScroll = new St.ScrollView({
            style_class: 'topbar-lyrics-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._lyricsListBox,
        });
        lyricsItem.add_child(this._lyricsScroll);
        this.menu.addMenuItem(lyricsItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Quick instrumental toggle + optional player switcher
        this._instrumentalSwitchItem = new PopupMenu.PopupSwitchMenuItem(
            'Show Instrumental Breaks',
            this._settings.get_boolean('show-instrumental'));
        this._instrumentalSwitchItem.connect('toggled', (_item, state) => {
            if (this._settings.get_boolean('show-instrumental') !== state)
                this._settings.set_boolean('show-instrumental', state);
        });
        this.menu.addMenuItem(this._instrumentalSwitchItem);

        // Optional player switcher submenu (shown only when >1 MPRIS players exist)
        this._playerSwitchSubmenu = new PopupMenu.PopupSubMenuMenuItem('Switch Player');
        this.menu.addMenuItem(this._playerSwitchSubmenu);

        // Footer actions
        const footerItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        const footerRow = new St.BoxLayout({
            style_class: 'topbar-lyrics-footer',
            x_expand: true,
        });

        const refreshBtn = new St.Button({
            style_class: 'button topbar-lyrics-footer-btn',
            x_expand: true,
            child: this._createLabelWithIcon('view-refresh-symbolic', 'Refresh Lyrics'),
        });
        refreshBtn.connect('clicked', () => {
            const track = this._mpris.activePlayer?.track;
            if (track)
                this._loadLyricsForTrack(track, true);
        });

        const prefsBtn = new St.Button({
            style_class: 'button topbar-lyrics-footer-btn',
            x_expand: true,
            child: this._createLabelWithIcon('preferences-system-symbolic', 'Preferences'),
        });
        prefsBtn.connect('clicked', () => {
            this.menu.close();
            this._extension.openPreferences();
        });

        footerRow.add_child(refreshBtn);
        footerRow.add_child(prefsBtn);
        footerItem.add_child(footerRow);
        this.menu.addMenuItem(footerItem);
    }

    _createMenuIconButton(iconName, accessibleName, onClick) {
        const btn = new St.Button({
            style_class: 'button topbar-lyrics-icon-btn',
            accessible_name: accessibleName,
            child: new St.Icon({
                icon_name: iconName,
                icon_size: 16,
            }),
        });
        btn.connect('clicked', onClick);
        return btn;
    }

    _createLabelWithIcon(iconName, text) {
        const box = new St.BoxLayout({
            style_class: 'topbar-lyrics-btn-content',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(new St.Icon({
            icon_name: iconName,
            icon_size: 14,
        }));
        box.add_child(new St.Label({
            text,
            y_align: Clutter.ActorAlign.CENTER,
        }));
        return box;
    }

    _connectSignals() {
        this._mpris.connectObject(
            'active-player-changed', () => this._onActiveStateChanged(),
            'state-changed', () => this._onActiveStateChanged(),
            'position-synced', () => this._updateSyncedLine(false),
            this);

        this._settings.connectObject(
            'changed::max-label-width', () => this._applyAppearanceSettings(),
            'changed::font-size-px', () => this._applyAppearanceSettings(),
            'changed::popover-font-size-px', () => this._applyAppearanceSettings(),
            'changed::letter-spacing-px', () => this._applyAppearanceSettings(),
            'changed::font-weight', () => this._applyAppearanceSettings(),
            'changed::font-family', () => this._applyAppearanceSettings(),
            'changed::show-inline-controls', () => this._applyAppearanceSettings(),
            'changed::show-status-icon', () => this._applyAppearanceSettings(),
            'changed::show-track-when-no-lyrics', () => this._updateTopbarText(false),
            'changed::show-instrumental', () => {
                this._instrumentalSwitchItem?.setToggleState(
                    this._settings.get_boolean('show-instrumental'));
                this._refreshDisplayLines();
                this._activeLineIndex = -1;
                this._rebuildLyricsMenuContent();
                this._updateTickTimer();
                this._updateSyncedLine(false);
            },
            'changed::convert-to-simplified', () => {
                this._refreshDisplayLines();
                this._updateMenuHeader();
                this._rebuildLyricsMenuContent();
                this._updateSyncedLine(false);
                this._updateTopbarText(false);
            },
            'changed::hide-when-stopped', () => this._updateVisibility(),
            'changed::lyric-offset-ms', () => {
                this._updateOffsetLabel();
                this._updateSyncedLine(false);
            },
            'changed::enable-online-lyrics', () => {
                const track = this._mpris.activePlayer?.track;
                if (track)
                    this._loadLyricsForTrack(track, false);
            },
            'changed::lyrics-provider-mode', () => {
                const track = this._mpris.activePlayer?.track;
                if (track)
                    this._loadLyricsForTrack(track, true);
            },
            'changed::local-lyrics-dir', () => {
                const track = this._mpris.activePlayer?.track;
                if (track)
                    this._loadLyricsForTrack(track, true);
            },
            this);

        this.menu.connectObject('open-state-changed', (_menu, isOpen) => {
            if (isOpen) {
                this._rebuildPlayerSwitcher();
                this._mpris.activePlayer?.syncPosition();
                this._scheduleScrollActiveRowIntoView();
            }
        }, this);
    }

    _buildFontFamilyCss() {
        const rawFamily = this._settings.get_string('font-family').trim();
        if (!rawFamily)
            return '';
        // Strip characters that could break out of a quoted CSS declaration.
        const safeFamily = rawFamily.replace(/["';{}]/g, '').trim();
        return safeFamily ? `font-family: "${safeFamily}";` : '';
    }

    _applyAppearanceSettings() {
        const maxWidth = this._settings.get_int('max-label-width');
        const fontSizePx = this._settings.get_int('font-size-px');
        const popoverFontSizePx = this._settings.get_int('popover-font-size-px');
        const letterSpacingPx = this._settings.get_int('letter-spacing-px');
        const fontWeight = this._settings.get_int('font-weight');
        const fontFamilyCss = this._buildFontFamilyCss();

        this._lyricLabel.style = [
            `max-width: ${maxWidth}px;`,
            `font-size: ${fontSizePx}px;`,
            `font-weight: ${fontWeight};`,
            `letter-spacing: ${letterSpacingPx}px;`,
            fontFamilyCss,
        ].filter(Boolean).join(' ');

        this._lyricsListBox.style = [
            `font-size: ${popoverFontSizePx}px;`,
            `letter-spacing: ${letterSpacingPx}px;`,
            fontFamilyCss,
        ].filter(Boolean).join(' ');

        const showInline = this._settings.get_boolean('show-inline-controls');
        this._prevButton.visible = showInline;
        this._playPauseButton.visible = showInline;
        this._nextButton.visible = showInline;

        const showIcon = this._settings.get_boolean('show-status-icon');
        this._statusIcon.visible = showIcon;

        this._updateOffsetLabel();
        this._updateVisibility();
    }

    _nudgeOffset(deltaMs) {
        const current = this._settings.get_int('lyric-offset-ms');
        const next = Math.max(-10000, Math.min(10000, current + deltaMs));
        this._settings.set_int('lyric-offset-ms', next);
    }

    _updateOffsetLabel() {
        const offsetMs = this._settings.get_int('lyric-offset-ms');
        const sign = offsetMs > 0 ? '+' : '';
        this._offsetResetBtn.label = `${sign}${(offsetMs / 1000).toFixed(2)}s`;
    }

    _onActiveStateChanged() {
        const player = this._mpris.activePlayer;
        const track = player?.track ?? null;

        this._updateControlsState();
        this._updateMenuHeader();
        this._updateVisibility();

        const nextKey = track ? track.cacheKey : '';
        if (nextKey !== this._currentTrackKey) {
            this._currentTrackKey = nextKey;
            this._activeLineIndex = -1;
            this._lyricsState = {
                status: 'none',
                lines: [],
                offsetMs: 0,
                plainLyrics: '',
                source: 'none',
            };
            this._displayLines = [];

            if (track) {
                this._loadLyricsForTrack(track, false);
            } else {
                this._cancelPendingFetch();
                this._loading = false;
                this._rebuildLyricsMenuContent();
            }
        }

        this._updateTickTimer();
        this._updateSyncedLine(false);
    }

    _updateControlsState() {
        const player = this._mpris.activePlayer;
        const isPlaying = player?.playbackStatus === 'Playing';
        const playIcon = isPlaying ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic';

        this._playPauseButton.child.icon_name = playIcon;
        this._menuPlayBtn.child.icon_name = playIcon;
        this._statusIcon.icon_name = isPlaying ? 'audio-x-generic-symbolic' : 'media-playback-pause-symbolic';

        const hasPlayer = Boolean(player);
        this._prevButton.reactive = hasPlayer && player.canGoPrevious;
        this._nextButton.reactive = hasPlayer && player.canGoNext;
        this._playPauseButton.reactive = hasPlayer && (player.canPlay || player.canPause);

        this._menuPrevBtn.reactive = this._prevButton.reactive;
        this._menuPlayBtn.reactive = this._playPauseButton.reactive;
        this._menuNextBtn.reactive = this._nextButton.reactive;
        this._raiseButton.visible = hasPlayer;
    }

    _updateMenuHeader() {
        const player = this._mpris.activePlayer;
        const track = player?.track;

        if (!player || !track) {
            this._menuTitleLabel.text = player ? `${player.identity} (Stopped)` : 'No active media player';
            this._menuSubtitleLabel.text = 'Start playing a track to view synced lyrics';
            this._menuSourceLabel.text = '';
            return;
        }

        this._menuTitleLabel.text = this._formatDisplayText(track.title);
        const subtitleParts = [track.artist, track.album]
            .filter(Boolean)
            .map(part => this._formatDisplayText(part));
        this._menuSubtitleLabel.text = subtitleParts.join(' — ') || player.identity;

        if (this._loading)
            this._menuSourceLabel.text = `${player.identity} · Searching lyrics…`;
        else if (this._lyricsState.status === 'synced')
            this._menuSourceLabel.text = `${player.identity} · Synced (${this._lyricsState.source})`;
        else if (this._lyricsState.status === 'plain')
            this._menuSourceLabel.text = `${player.identity} · Unsynced (${this._lyricsState.source})`;
        else
            this._menuSourceLabel.text = `${player.identity} · No lyrics found`;
    }

    _updateVisibility() {
        const player = this._mpris.activePlayer;
        const hideWhenStopped = this._settings.get_boolean('hide-when-stopped');
        const hasActivePlayback = Boolean(
            player &&
            player.track &&
            player.playbackStatus !== 'Stopped');

        this.visible = !hideWhenStopped || hasActivePlayback;
    }

    _cancelPendingFetch() {
        this._fetchGeneration += 1;
        this._fetchCancellable?.cancel();
        this._fetchCancellable = null;
    }

    async _loadLyricsForTrack(track, forceRefresh) {
        this._cancelPendingFetch();

        const generation = this._fetchGeneration;
        const cancellable = new Gio.Cancellable();
        this._fetchCancellable = cancellable;
        this._loading = true;
        this._updateMenuHeader();
        this._rebuildLyricsMenuContent();
        this._updateTopbarText(false);

        try {
            const result = await this._lyricsProvider.getLyrics(track, cancellable, forceRefresh);
            if (generation !== this._fetchGeneration)
                return;

            this._lyricsState = result;
            this._refreshDisplayLines();
            this._loading = false;
            this._activeLineIndex = -1;
            this._updateMenuHeader();
            this._rebuildLyricsMenuContent();
            this._updateTickTimer();
            this._updateSyncedLine(false);
        } catch (e) {
            if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED) || generation !== this._fetchGeneration)
                return;

            logError(e, '[TopbarLyrics] Failed to load lyrics');
            this._loading = false;
            this._lyricsState = {
                status: 'none',
                lines: [],
                offsetMs: 0,
                plainLyrics: '',
                source: 'error',
            };
            this._displayLines = [];
            this._updateMenuHeader();
            this._rebuildLyricsMenuContent();
            this._updateTopbarText(false);
        }
    }

    _formatDisplayText(text) {
        if (!text)
            return '';
        return this._settings.get_boolean('convert-to-simplified')
            ? toSimplifiedChinese(text)
            : text;
    }

    _refreshDisplayLines() {
        if (this._lyricsState.status !== 'synced') {
            this._displayLines = [];
            return;
        }
        const showInstrumental = this._settings.get_boolean('show-instrumental');
        const filtered = getDisplayLines(this._lyricsState.lines, showInstrumental);
        const toSimp = this._settings.get_boolean('convert-to-simplified');
        this._displayLines = toSimp
            ? filtered.map(line => ({timeMs: line.timeMs, text: toSimplifiedChinese(line.text)}))
            : filtered;
    }

    _updateTickTimer() {
        const shouldTick =
            this._mpris.activePlayer?.playbackStatus === 'Playing' &&
            this._lyricsState.status === 'synced' &&
            this._displayLines.length > 0;

        if (shouldTick && !this._tickTimerId) {
            this._tickTimerId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT,
                LYRIC_TICK_INTERVAL_MS,
                () => {
                    if (this._mpris.activePlayer?.playbackStatus === 'Playing' &&
                        this._lyricsState.status === 'synced') {
                        this._updateSyncedLine(true);
                        return GLib.SOURCE_CONTINUE;
                    }
                    this._tickTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                });
        } else if (!shouldTick && this._tickTimerId) {
            GLib.Source.remove(this._tickTimerId);
            this._tickTimerId = 0;
        }
    }

    _getEffectiveOffsetMs() {
        return (this._lyricsState.offsetMs || 0) + this._settings.get_int('lyric-offset-ms');
    }

    _updateSyncedLine(animate) {
        const player = this._mpris.activePlayer;
        if (!player || !player.track || this._lyricsState.status !== 'synced') {
            this._updateTopbarText(false);
            return;
        }

        const positionMs = player.getCurrentPositionMs() + this._getEffectiveOffsetMs();
        const nextIndex = findActiveLineIndex(this._displayLines, positionMs);

        if (nextIndex !== this._activeLineIndex) {
            this._activeLineIndex = nextIndex;
            this._updateLineRowHighlight();
            this._scrollActiveRowIntoView();
            this._updateTopbarText(animate);
        } else if (!this._lastBarText) {
            this._updateTopbarText(false);
        }
    }

    _formatTrackFallback(track) {
        if (!track)
            return 'Topbar Lyrics';
        const title = this._formatDisplayText(track.title);
        const artist = this._formatDisplayText(track.artist);
        return artist ? `${artist} — ${title}` : title;
    }

    _updateTopbarText(animate) {
        const player = this._mpris.activePlayer;
        const track = player?.track;
        const showFallback = this._settings.get_boolean('show-track-when-no-lyrics');

        let text = '';
        if (!player || !track) {
            text = 'No media playing';
        } else if (this._lyricsState.status === 'synced') {
            if (this._activeLineIndex >= 0) {
                const line = this._displayLines[this._activeLineIndex];
                text = line?.text || (showFallback ? `♪ ${this._formatTrackFallback(track)}` : '♪');
            } else {
                text = showFallback ? `♪ ${this._formatTrackFallback(track)}` : '♪';
            }
        } else if (showFallback) {
            text = this._formatTrackFallback(track);
        } else {
            text = '♪';
        }

        if (text === this._lastBarText)
            return;

        this._lastBarText = text;
        if (animate && this.visible) {
            this._lyricLabel.remove_all_transitions();
            this._lyricLabel.opacity = 115;
            this._lyricLabel.text = text;
            this._lyricLabel.ease({
                opacity: 255,
                duration: 180,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
        } else {
            this._lyricLabel.text = text;
        }
    }

    _rebuildLyricsMenuContent() {
        this._lyricsListBox.destroy_all_children();
        this._lineRows = [];

        if (!this._mpris.activePlayer?.track) {
            this._lyricsListBox.add_child(new St.Label({
                text: 'Play music in Spotify, your browser, or any MPRIS player.',
                style_class: 'topbar-lyrics-empty',
            }));
            return;
        }

        if (this._loading) {
            this._lyricsListBox.add_child(new St.Label({
                text: 'Searching for synced lyrics…',
                style_class: 'topbar-lyrics-empty',
            }));
            return;
        }

        if (this._lyricsState.status === 'synced') {
            this._displayLines.forEach(line => {
                const displayText = line.text || '♪  Instrumental';
                const rowBtn = new St.Button({
                    style_class: 'topbar-lyrics-row',
                    can_focus: true,
                    x_expand: true,
                    x_align: Clutter.ActorAlign.FILL,
                });

                const rowBox = new St.BoxLayout({
                    style_class: 'topbar-lyrics-row-box',
                    x_expand: true,
                });
                const timeLabel = new St.Label({
                    text: formatTimeMs(line.timeMs),
                    style_class: 'topbar-lyrics-row-time',
                    y_align: Clutter.ActorAlign.START,
                });
                const textLabel = new St.Label({
                    text: displayText,
                    style_class: 'topbar-lyrics-row-text',
                    x_expand: true,
                });
                textLabel.clutter_text.line_wrap = true;
                textLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;

                rowBox.add_child(timeLabel);
                rowBox.add_child(textLabel);
                rowBtn.set_child(rowBox);

                rowBtn.connect('clicked', () => {
                    const player = this._mpris.activePlayer;
                    if (!player?.canSeek)
                        return;
                    const seekMs = Math.max(0, line.timeMs - this._getEffectiveOffsetMs());
                    player.setPositionMs(seekMs);
                });

                this._lineRows.push(rowBtn);
                this._lyricsListBox.add_child(rowBtn);
            });

            this._updateLineRowHighlight();
            return;
        }

        if (this._lyricsState.status === 'plain') {
            const plainLabel = new St.Label({
                text: this._formatDisplayText(this._lyricsState.plainLyrics),
                style_class: 'topbar-lyrics-plain',
                x_expand: true,
            });
            plainLabel.clutter_text.line_wrap = true;
            plainLabel.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
            this._lyricsListBox.add_child(plainLabel);
            return;
        }

        this._lyricsListBox.add_child(new St.Label({
            text: 'No synced or plain lyrics found for this track.',
            style_class: 'topbar-lyrics-empty',
        }));
    }

    _updateLineRowHighlight() {
        for (let i = 0; i < this._lineRows.length; i++) {
            const row = this._lineRows[i];
            row.remove_style_class_name('active-lyric-line');
            row.remove_style_class_name('past-lyric-line');

            if (i === this._activeLineIndex)
                row.add_style_class_name('active-lyric-line');
            else if (i < this._activeLineIndex)
                row.add_style_class_name('past-lyric-line');
        }
    }

    _scheduleScrollActiveRowIntoView() {
        if (this._scrollIdleId) {
            GLib.Source.remove(this._scrollIdleId);
            this._scrollIdleId = 0;
        }
        this._scrollIdleId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._scrollIdleId = 0;
            this._scrollActiveRowIntoView();
            return GLib.SOURCE_REMOVE;
        });
    }

    _scrollActiveRowIntoView() {
        if (!this.menu.isOpen || this._activeLineIndex < 0)
            return;
        const row = this._lineRows[this._activeLineIndex];
        if (!row)
            return;

        const vadj = this._lyricsScroll.vadjustment;
        if (!vadj || vadj.page_size <= 0 || row.height <= 0)
            return;

        const target = Math.max(
            0,
            Math.min(
                vadj.upper - vadj.page_size,
                row.y - (vadj.page_size / 2) + (row.height / 2)));
        vadj.value = target;
    }

    _rebuildPlayerSwitcher() {
        this._playerSwitchSubmenu.menu.removeAll();
        const players = this._mpris.players;
        if (players.length <= 1) {
            this._playerSwitchSubmenu.visible = false;
            return;
        }

        this._playerSwitchSubmenu.visible = true;
        for (const player of players) {
            const title = player.track?.title
                ? `${player.identity} — ${player.track.title}`
                : player.identity;
            const item = new PopupMenu.PopupMenuItem(title);
            item.setOrnament(
                player === this._mpris.activePlayer
                    ? PopupMenu.Ornament.DOT
                    : PopupMenu.Ornament.NONE);
            item.connect('activate', () => {
                this._mpris.setManualPlayer(player.busName);
            });
            this._playerSwitchSubmenu.menu.addMenuItem(item);
        }
    }

    destroy() {
        if (this._tickTimerId) {
            GLib.Source.remove(this._tickTimerId);
            this._tickTimerId = 0;
        }
        if (this._scrollIdleId) {
            GLib.Source.remove(this._scrollIdleId);
            this._scrollIdleId = 0;
        }
        this._cancelPendingFetch();
        this._lyricLabel?.remove_all_transitions();
        this._mpris?.disconnectObject(this);
        this._settings?.disconnectObject(this);
        this.menu?.disconnectObject(this);
        this._lineRows = [];

        super.destroy();
    }
});

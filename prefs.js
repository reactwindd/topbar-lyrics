import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const PANEL_POSITIONS = [
    {value: 'left', label: 'Left'},
    {value: 'center', label: 'Center'},
    {value: 'right', label: 'Right'},
];

const PROVIDER_MODES = [
    {value: 'auto', label: 'Auto (LRCLIB, NetEase fallback for CJK / missing)'},
    {value: 'netease-first', label: 'NetEase First (Best for Chinese songs)'},
    {value: 'lrclib-only', label: 'LRCLIB Only'},
    {value: 'netease-only', label: 'NetEase Only'},
];

function createComboRow(settings, key, title, subtitle, options) {
    const model = new Gtk.StringList();
    for (const opt of options)
        model.append(opt.label);

    const row = new Adw.ComboRow({
        title,
        subtitle,
        model,
    });
    const idx = Math.max(0, options.findIndex(opt => opt.value === settings.get_string(key)));
    row.selected = idx;
    row.connect('notify::selected', () => {
        const picked = options[row.selected]?.value;
        if (picked && settings.get_string(key) !== picked)
            settings.set_string(key, picked);
    });
    return row;
}

export default class TopbarLyricsPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        // Page 1: Topbar & Display
        const appearancePage = new Adw.PreferencesPage({
            title: 'Top Bar',
            icon_name: 'preferences-desktop-display-symbolic',
        });
        window.add(appearancePage);

        const placementGroup = new Adw.PreferencesGroup({
            title: 'Placement',
            description: 'Control where synced lyrics appear on the GNOME top bar.',
        });
        appearancePage.add(placementGroup);

        const positionRow = createComboRow(
            settings,
            'panel-position',
            'Panel Section',
            'Side of the top bar where lyrics are placed',
            PANEL_POSITIONS);
        placementGroup.add(positionRow);

        const indexRow = new Adw.SpinRow({
            title: 'Section Index',
            subtitle: 'Order within the chosen panel section (1 places right after Activities)',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 20,
                step_increment: 1,
                value: settings.get_int('panel-index'),
            }),
        });
        settings.bind('panel-index', indexRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        placementGroup.add(indexRow);

        const widthRow = new Adw.SpinRow({
            title: 'Maximum Lyric Width (px)',
            subtitle: 'Long lines truncate cleanly with an ellipsis beyond this width',
            adjustment: new Gtk.Adjustment({
                lower: 120,
                upper: 900,
                step_increment: 20,
                value: settings.get_int('max-label-width'),
            }),
        });
        settings.bind('max-label-width', widthRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        placementGroup.add(widthRow);

        const typographyGroup = new Adw.PreferencesGroup({
            title: 'Typography',
            description: 'Increase size or spacing for clearer CJK / Chinese characters.',
        });
        appearancePage.add(typographyGroup);

        const fontSizeRow = new Adw.SpinRow({
            title: 'Top Bar Font Size (px)',
            subtitle: 'Try 16–19 px if Chinese characters look small',
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 26,
                step_increment: 1,
                value: settings.get_int('font-size-px'),
            }),
        });
        settings.bind('font-size-px', fontSizeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        typographyGroup.add(fontSizeRow);

        const popoverFontSizeRow = new Adw.SpinRow({
            title: 'Popover Lyrics Font Size (px)',
            subtitle: 'Text size for the full scrollable lyrics menu',
            adjustment: new Gtk.Adjustment({
                lower: 10,
                upper: 26,
                step_increment: 1,
                value: settings.get_int('popover-font-size-px'),
            }),
        });
        settings.bind('popover-font-size-px', popoverFontSizeRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        typographyGroup.add(popoverFontSizeRow);

        const letterSpacingRow = new Adw.SpinRow({
            title: 'Character Spacing (px)',
            subtitle: 'Add 1–2 px to keep dense characters visually separated',
            adjustment: new Gtk.Adjustment({
                lower: 0,
                upper: 8,
                step_increment: 1,
                value: settings.get_int('letter-spacing-px'),
            }),
        });
        settings.bind('letter-spacing-px', letterSpacingRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        typographyGroup.add(letterSpacingRow);

        const fontWeightRow = new Adw.SpinRow({
            title: 'Top Bar Font Weight',
            subtitle: '400 = Regular (cleaner CJK strokes), 500 = Medium, 700 = Bold',
            adjustment: new Gtk.Adjustment({
                lower: 300,
                upper: 800,
                step_increment: 100,
                page_increment: 100,
                value: settings.get_int('font-weight'),
            }),
        });
        settings.bind('font-weight', fontWeightRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        typographyGroup.add(fontWeightRow);

        const fontFamilyRow = new Adw.EntryRow({
            title: 'Custom Font Family (optional, e.g. Noto Sans CJK SC)',
        });
        settings.bind('font-family', fontFamilyRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        typographyGroup.add(fontFamilyRow);

        const displayGroup = new Adw.PreferencesGroup({
            title: 'Behavior',
        });
        appearancePage.add(displayGroup);

        const inlineControlsRow = new Adw.SwitchRow({
            title: 'Show Inline Playback Buttons',
            subtitle: 'Add compact Previous / Play-Pause / Next buttons directly in the top bar',
        });
        settings.bind('show-inline-controls', inlineControlsRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(inlineControlsRow);

        const statusIconRow = new Adw.SwitchRow({
            title: 'Show Music Icon',
            subtitle: 'Display a small playback icon beside the active lyric line',
        });
        settings.bind('show-status-icon', statusIconRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(statusIconRow);

        const fallbackRow = new Adw.SwitchRow({
            title: 'Show Track Info When No Lyrics',
            subtitle: 'Show Artist — Title during intros or when no synced lyrics are found',
        });
        settings.bind('show-track-when-no-lyrics', fallbackRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(fallbackRow);

        const instrumentalRow = new Adw.SwitchRow({
            title: 'Show Instrumental Breaks',
            subtitle: 'When off, keeps the previous lyric line visible across empty or instrumental LRC markers',
        });
        settings.bind('show-instrumental', instrumentalRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(instrumentalRow);

        const simplifiedRow = new Adw.SwitchRow({
            title: 'Convert to Simplified Chinese',
            subtitle: 'Automatically display Traditional Chinese lyrics and track titles in Simplified Chinese',
        });
        settings.bind('convert-to-simplified', simplifiedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(simplifiedRow);

        const hideStoppedRow = new Adw.SwitchRow({
            title: 'Hide When Stopped',
            subtitle: 'Hide the top bar text when no player is playing or paused',
        });
        settings.bind('hide-when-stopped', hideStoppedRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        displayGroup.add(hideStoppedRow);

        // Page 2: Lyrics & Players
        const lyricsPage = new Adw.PreferencesPage({
            title: 'Lyrics & Players',
            icon_name: 'audio-x-generic-symbolic',
        });
        window.add(lyricsPage);

        const sourcesGroup = new Adw.PreferencesGroup({
            title: 'Lyrics Sources & Sync',
            description: 'Local .lrc files are checked first, followed by cached and online providers.',
        });
        lyricsPage.add(sourcesGroup);

        const onlineRow = new Adw.SwitchRow({
            title: 'Fetch Online Lyrics',
            subtitle: 'Automatically look up time-synced lyrics from LRCLIB / NetEase',
        });
        settings.bind('enable-online-lyrics', onlineRow, 'active', Gio.SettingsBindFlags.DEFAULT);
        sourcesGroup.add(onlineRow);

        const providerRow = createComboRow(
            settings,
            'lyrics-provider-mode',
            'Online Provider Priority',
            'Auto switches to NetEase when a CJK song only returns missing or English lyrics',
            PROVIDER_MODES);
        sourcesGroup.add(providerRow);

        const localDirRow = new Adw.EntryRow({
            title: 'Local Lyrics Folder (.lrc / .yaml, ~/.lrc auto-checked)',
        });
        settings.bind('local-lyrics-dir', localDirRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        sourcesGroup.add(localDirRow);

        const offsetRow = new Adw.SpinRow({
            title: 'Global Sync Offset (ms)',
            subtitle: 'Positive values advance lyrics earlier; negative values delay them',
            adjustment: new Gtk.Adjustment({
                lower: -10000,
                upper: 10000,
                step_increment: 100,
                value: settings.get_int('lyric-offset-ms'),
            }),
        });
        settings.bind('lyric-offset-ms', offsetRow, 'value', Gio.SettingsBindFlags.DEFAULT);
        sourcesGroup.add(offsetRow);

        const playersGroup = new Adw.PreferencesGroup({
            title: 'MPRIS Players',
            description: 'Leave empty to automatically follow whichever media player is playing.',
        });
        lyricsPage.add(playersGroup);

        const preferredRow = new Adw.EntryRow({
            title: 'Preferred Player Filter (e.g. spotify, firefox, mpd)',
        });
        settings.bind('preferred-player', preferredRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        playersGroup.add(preferredRow);

        const ignoredRow = new Adw.EntryRow({
            title: 'Ignored Players (comma-separated)',
        });
        settings.bind('ignored-players', ignoredRow, 'text', Gio.SettingsBindFlags.DEFAULT);
        playersGroup.add(ignoredRow);

        const cacheGroup = new Adw.PreferencesGroup({
            title: 'Cache',
        });
        lyricsPage.add(cacheGroup);

        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'topbar-lyrics']);
        const clearCacheRow = new Adw.ActionRow({
            title: 'Clear Cached Lyrics',
            subtitle: cacheDir,
        });
        const clearButton = new Gtk.Button({
            label: 'Clear',
            valign: Gtk.Align.CENTER,
            css_classes: ['destructive-action'],
        });
        clearButton.connect('clicked', () => {
            const removed = this._clearCacheDir(cacheDir);
            clearCacheRow.subtitle = `Cleared ${removed} cached file(s)`;
        });
        clearCacheRow.add_suffix(clearButton);
        cacheGroup.add(clearCacheRow);
    }

    _clearCacheDir(cacheDir) {
        const dir = Gio.File.new_for_path(cacheDir);
        if (!dir.query_exists(null))
            return 0;

        let removed = 0;
        try {
            const enumerator = dir.enumerate_children(
                'standard::name',
                Gio.FileQueryInfoFlags.NONE,
                null);
            let info;
            while ((info = enumerator.next_file(null)) !== null) {
                if (dir.get_child(info.get_name()).delete(null))
                    removed += 1;
            }
            enumerator.close(null);
        } catch (e) {
            logError(e, '[TopbarLyrics] Failed to clear cache directory');
        }
        return removed;
    }
}

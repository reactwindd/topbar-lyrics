import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {MprisManager} from './src/mprisClient.js';
import {LyricsProvider} from './src/lyricsProvider.js';
import {TopbarLyricsIndicator} from './src/panelIndicator.js';

const INDICATOR_ROLE = 'topbar-lyrics-indicator';

export default class TopbarLyricsExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._mpris = new MprisManager(this._settings);
        this._lyricsProvider = new LyricsProvider(this._settings);

        this._createIndicator();

        this._settings.connectObject(
            'changed::panel-position', () => this._repositionIndicator(),
            'changed::panel-index', () => this._repositionIndicator(),
            this);
    }

    _createIndicator() {
        const position = this._settings.get_string('panel-position');
        const index = this._settings.get_int('panel-index');

        this._indicator = new TopbarLyricsIndicator(
            this,
            this._settings,
            this._mpris,
            this._lyricsProvider);

        Main.panel.addToStatusArea(INDICATOR_ROLE, this._indicator, index, position);
    }

    _repositionIndicator() {
        if (!this._indicator)
            return;

        this._indicator.destroy();
        this._indicator = null;
        this._createIndicator();
    }

    disable() {
        this._settings?.disconnectObject(this);

        this._indicator?.destroy();
        this._indicator = null;

        this._mpris?.destroy();
        this._mpris = null;

        this._lyricsProvider?.destroy();
        this._lyricsProvider = null;

        this._settings = null;
    }
}

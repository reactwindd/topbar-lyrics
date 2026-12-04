import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Shell from 'gi://Shell';

import {extractTrackInfo} from './lrcParser.js';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_OBJECT_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const POSITION_RESYNC_SECONDS = 3;

const DBUS_XML = `
<node>
  <interface name="org.freedesktop.DBus">
    <method name="ListNames">
      <arg type="as" direction="out"/>
    </method>
    <signal name="NameOwnerChanged">
      <arg type="s" direction="out"/>
      <arg type="s" direction="out"/>
      <arg type="s" direction="out"/>
    </signal>
  </interface>
</node>`;

const MPRIS_ROOT_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2">
    <method name="Raise"/>
    <property name="CanRaise" type="b" access="read"/>
    <property name="Identity" type="s" access="read"/>
    <property name="DesktopEntry" type="s" access="read"/>
  </interface>
</node>`;

const MPRIS_PLAYER_XML = `
<node>
  <interface name="org.mpris.MediaPlayer2.Player">
    <method name="PlayPause"/>
    <method name="Next"/>
    <method name="Previous"/>
    <method name="Seek">
      <arg type="x" direction="in"/>
    </method>
    <method name="SetPosition">
      <arg type="o" direction="in"/>
      <arg type="x" direction="in"/>
    </method>
    <signal name="Seeked">
      <arg type="x" direction="out"/>
    </signal>
    <property name="PlaybackStatus" type="s" access="read"/>
    <property name="Rate" type="d" access="read"/>
    <property name="Metadata" type="a{sv}" access="read"/>
    <property name="Position" type="x" access="read"/>
    <property name="CanGoNext" type="b" access="read"/>
    <property name="CanGoPrevious" type="b" access="read"/>
    <property name="CanPlay" type="b" access="read"/>
    <property name="CanPause" type="b" access="read"/>
    <property name="CanSeek" type="b" access="read"/>
  </interface>
</node>`;

const DBusProxy = Gio.DBusProxy.makeProxyWrapper(DBUS_XML);
const MprisRootProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_ROOT_XML);
const MprisPlayerProxy = Gio.DBusProxy.makeProxyWrapper(MPRIS_PLAYER_XML);

const MprisPlayer = GObject.registerClass({
    Signals: {
        'changed': {},
        'position-synced': {},
        'closed': {},
    },
}, class MprisPlayer extends GObject.Object {
    _init(busName) {
        super._init();

        this.busName = busName;
        this._closed = false;
        this._cancellable = new Gio.Cancellable();
        this._syncGeneration = 0;

        this._track = null;
        this._playbackStatus = 'Stopped';
        this._rate = 1.0;
        this._anchorPositionUs = 0;
        this._anchorMonotonicUs = GLib.get_monotonic_time();

        this._rootProxy = new MprisRootProxy(
            Gio.DBus.session,
            busName,
            MPRIS_OBJECT_PATH,
            this._onRootProxyReady.bind(this),
            this._cancellable);

        this._playerProxy = new MprisPlayerProxy(
            Gio.DBus.session,
            busName,
            MPRIS_OBJECT_PATH,
            this._onPlayerProxyReady.bind(this),
            this._cancellable);
    }

    get identity() {
        return this._rootProxy?.Identity || this.busName.slice(MPRIS_PREFIX.length);
    }

    get desktopEntry() {
        return this._rootProxy?.DesktopEntry || '';
    }

    get playbackStatus() {
        return this._playbackStatus;
    }

    get track() {
        return this._track;
    }

    get canPlay() {
        return Boolean(this._playerProxy?.CanPlay);
    }

    get canPause() {
        return Boolean(this._playerProxy?.CanPause);
    }

    get canGoNext() {
        return Boolean(this._playerProxy?.CanGoNext);
    }

    get canGoPrevious() {
        return Boolean(this._playerProxy?.CanGoPrevious);
    }

    get canSeek() {
        return Boolean(this._playerProxy?.CanSeek && this._track?.trackId);
    }

    getCurrentPositionMs() {
        let posUs = this._anchorPositionUs;
        if (this._playbackStatus === 'Playing') {
            const elapsedUs = Math.max(0, GLib.get_monotonic_time() - this._anchorMonotonicUs);
            const rate = this._rate > 0 ? this._rate : 1.0;
            posUs += elapsedUs * rate;
        }
        return Math.max(0, Math.round(posUs / 1000));
    }

    playPause() {
        this._playerProxy?.PlayPauseAsync().catch(logError);
    }

    next() {
        this._playerProxy?.NextAsync().catch(logError);
    }

    previous() {
        this._playerProxy?.PreviousAsync().catch(logError);
    }

    setPositionMs(posMs) {
        if (!this.canSeek || !this._track?.trackId)
            return;

        const targetUs = Math.max(0, Math.round(posMs * 1000));
        this._anchorPositionUs = targetUs;
        this._anchorMonotonicUs = GLib.get_monotonic_time();
        this.emit('position-synced');

        this._playerProxy?.SetPositionAsync(this._track.trackId, targetUs).catch(logError);
    }

    raise() {
        if (this.desktopEntry) {
            const app = Shell.AppSystem.get_default().lookup_app(`${this.desktopEntry}.desktop`);
            if (app) {
                app.activate();
                return;
            }
        }
        if (this._rootProxy?.CanRaise)
            this._rootProxy.RaiseAsync().catch(logError);
    }

    syncPosition() {
        if (this._closed || !this._playerProxy)
            return;

        const gen = ++this._syncGeneration;
        const sentAtUs = GLib.get_monotonic_time();

        Gio.DBus.session.call(
            this.busName,
            MPRIS_OBJECT_PATH,
            'org.freedesktop.DBus.Properties',
            'Get',
            new GLib.Variant('(ss)', [MPRIS_PLAYER_IFACE, 'Position']),
            new GLib.VariantType('(v)'),
            Gio.DBusCallFlags.NONE,
            1500,
            this._cancellable,
            (conn, res) => {
                if (this._closed || gen !== this._syncGeneration)
                    return;

                try {
                    const reply = conn.call_finish(res);
                    const [innerVariant] = reply.deepUnpack();
                    const rawUs = Number(
                        typeof innerVariant?.deepUnpack === 'function'
                            ? innerVariant.deepUnpack()
                            : innerVariant);
                    if (!Number.isFinite(rawUs))
                        return;

                    const receivedAtUs = GLib.get_monotonic_time();
                    const halfRttUs = Math.min(250_000, Math.max(0, (receivedAtUs - sentAtUs) / 2));
                    const rate = this._rate > 0 ? this._rate : 1.0;

                    this._anchorPositionUs = Math.max(0, rawUs + (this._playbackStatus === 'Playing' ? halfRttUs * rate : 0));
                    this._anchorMonotonicUs = receivedAtUs;
                    this.emit('position-synced');
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.debug(`[TopbarLyrics] Position sync failed for ${this.busName}: ${e.message}`);
                }
            });
    }

    _onRootProxyReady(_proxy, error) {
        if (this._closed || error) {
            this.destroy();
            return;
        }
        this._rootProxy.connectObject('notify::g-name-owner', () => {
            if (!this._rootProxy?.g_name_owner)
                this.destroy();
        }, this);

        if (!this._rootProxy.g_name_owner)
            this.destroy();
    }

    _onPlayerProxyReady(_proxy, error) {
        if (this._closed || error) {
            this.destroy();
            return;
        }

        this._playerProxy.connectObject(
            'g-properties-changed', (_p, changed) => {
                this._handlePropertiesChanged(changed);
            },
            this);

        this._playerProxy.connectSignal('Seeked', (_p, _sender, [positionUs]) => {
            const parsedUs = Number(positionUs);
            if (!Number.isFinite(parsedUs))
                return;
            this._anchorPositionUs = Math.max(0, parsedUs);
            this._anchorMonotonicUs = GLib.get_monotonic_time();
            this.emit('position-synced');
        });

        this._refreshFromProxy(true);
    }

    _handlePropertiesChanged(changedVariant) {
        const changed = changedVariant?.deepUnpack?.() ?? {};
        const trackChanged = 'Metadata' in changed;
        const statusChanged = 'PlaybackStatus' in changed;
        const rateChanged = 'Rate' in changed;

        if (!trackChanged && !statusChanged && !rateChanged &&
            !('CanGoNext' in changed) && !('CanGoPrevious' in changed) &&
            !('CanPlay' in changed) && !('CanPause' in changed) && !('CanSeek' in changed))
            return;

        this._refreshFromProxy(trackChanged || statusChanged || rateChanged);
    }

    _refreshFromProxy(shouldSyncPosition) {
        if (this._closed || !this._playerProxy)
            return;

        const prevCacheKey = this._track?.cacheKey ?? '';
        const prevStatus = this._playbackStatus;

        const newStatus = this._playerProxy.PlaybackStatus || 'Stopped';
        const rawRate = Number(this._playerProxy.Rate);
        const newRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : 1.0;

        // Snapshot current interpolated position before updating rate/status.
        if (prevStatus === 'Playing' && newStatus !== 'Playing') {
            this._anchorPositionUs = this.getCurrentPositionMs() * 1000;
            this._anchorMonotonicUs = GLib.get_monotonic_time();
        }

        this._playbackStatus = newStatus;
        this._rate = newRate;
        this._track = extractTrackInfo(this._playerProxy.Metadata);

        const nextCacheKey = this._track?.cacheKey ?? '';
        if (nextCacheKey !== prevCacheKey) {
            this._anchorPositionUs = 0;
            this._anchorMonotonicUs = GLib.get_monotonic_time();
        }

        if (shouldSyncPosition)
            this.syncPosition();

        this.emit('changed');
    }

    destroy() {
        if (this._closed)
            return;
        this._closed = true;

        this._cancellable.cancel();
        this._rootProxy?.disconnectObject(this);
        this._playerProxy?.disconnectObject(this);
        this._rootProxy = null;
        this._playerProxy = null;

        this.emit('closed');
    }
});

/**
 * Tracks all active MPRIS players on the session D-Bus and picks the active one.
 */
export const MprisManager = GObject.registerClass({
    Signals: {
        'active-player-changed': {},
        'state-changed': {},
        'position-synced': {},
    },
}, class MprisManager extends GObject.Object {
    _init(settings) {
        super._init();

        this._settings = settings;
        this._players = new Map();
        this._activePlayer = null;
        this._manualBusName = null;
        this._cancellable = new Gio.Cancellable();
        this._resyncTimerId = 0;

        this._dbusProxy = new DBusProxy(
            Gio.DBus.session,
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            this._onDBusReady.bind(this),
            this._cancellable);

        this._settings.connectObject(
            'changed::preferred-player', () => this._selectActivePlayer(),
            'changed::ignored-players', () => this._selectActivePlayer(),
            this);
    }

    get activePlayer() {
        return this._activePlayer;
    }

    get players() {
        return [...this._players.values()].filter(p => !this._isIgnored(p));
    }

    setManualPlayer(busName) {
        this._manualBusName = busName || null;
        this._selectActivePlayer();
    }

    _onDBusReady(_proxy, error) {
        if (error) {
            if (!error.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                logError(error, '[TopbarLyrics] Failed to connect to org.freedesktop.DBus');
            return;
        }

        this._dbusProxy.ListNamesAsync()
            .then(([names]) => {
                for (const name of names) {
                    if (name.startsWith(MPRIS_PREFIX))
                        this._addPlayer(name);
                }
            })
            .catch(e => {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    logError(e, '[TopbarLyrics] ListNames failed');
            });

        this._dbusProxy.connectSignal('NameOwnerChanged', (_p, _sender, [name, oldOwner, newOwner]) => {
            if (!name.startsWith(MPRIS_PREFIX))
                return;

            if (oldOwner)
                this._removePlayer(name);
            if (newOwner)
                this._addPlayer(name);
        });
    }

    _addPlayer(busName) {
        if (this._players.has(busName))
            return;

        const player = new MprisPlayer(busName);
        this._players.set(busName, player);

        player.connectObject(
            'changed', () => {
                if (player === this._activePlayer)
                    this.emit('state-changed');
                this._selectActivePlayer();
            },
            'position-synced', () => {
                if (player === this._activePlayer)
                    this.emit('position-synced');
            },
            'closed', () => {
                this._removePlayer(busName);
            },
            this);

        this._selectActivePlayer();
    }

    _removePlayer(busName) {
        const player = this._players.get(busName);
        if (!player)
            return;

        this._players.delete(busName);
        player.disconnectObject(this);
        player.destroy();

        if (this._manualBusName === busName)
            this._manualBusName = null;

        this._selectActivePlayer();
    }

    _isIgnored(player) {
        const raw = this._settings.get_string('ignored-players');
        if (!raw.trim())
            return false;

        const haystacks = [
            player.busName.toLowerCase(),
            player.identity.toLowerCase(),
            player.desktopEntry.toLowerCase(),
        ];

        return raw
            .split(',')
            .map(s => s.trim().toLowerCase())
            .filter(Boolean)
            .some(needle => haystacks.some(h => h.includes(needle)));
    }

    _matchesPreferred(player) {
        const pref = this._settings.get_string('preferred-player').trim().toLowerCase();
        if (!pref)
            return false;

        return player.busName.toLowerCase().includes(pref) ||
            player.identity.toLowerCase().includes(pref) ||
            player.desktopEntry.toLowerCase().includes(pref);
    }

    _scorePlayer(player) {
        let score = 0;
        if (player.playbackStatus === 'Playing')
            score += 100;
        else if (player.playbackStatus === 'Paused')
            score += 40;
        else
            score += 10;

        if (player.track)
            score += 5;
        if (this._matchesPreferred(player))
            score += 20;
        if (this._manualBusName && player.busName === this._manualBusName)
            score += 200;
        if (player === this._activePlayer)
            score += 2;

        return score;
    }

    _selectActivePlayer() {
        const candidates = this.players;
        let best = null;
        let bestScore = -1;

        for (const player of candidates) {
            const score = this._scorePlayer(player);
            if (score > bestScore) {
                bestScore = score;
                best = player;
            }
        }

        if (best === this._activePlayer) {
            this._updateResyncTimer();
            return;
        }

        this._activePlayer = best;
        this._updateResyncTimer();

        if (this._activePlayer)
            this._activePlayer.syncPosition();

        this.emit('active-player-changed');
        this.emit('state-changed');
    }

    _updateResyncTimer() {
        const shouldRun = this._activePlayer?.playbackStatus === 'Playing';
        if (shouldRun && !this._resyncTimerId) {
            this._resyncTimerId = GLib.timeout_add_seconds(
                GLib.PRIORITY_DEFAULT,
                POSITION_RESYNC_SECONDS,
                () => {
                    if (this._activePlayer?.playbackStatus === 'Playing') {
                        this._activePlayer.syncPosition();
                        return GLib.SOURCE_CONTINUE;
                    }
                    this._resyncTimerId = 0;
                    return GLib.SOURCE_REMOVE;
                });
        } else if (!shouldRun && this._resyncTimerId) {
            GLib.Source.remove(this._resyncTimerId);
            this._resyncTimerId = 0;
        }
    }

    destroy() {
        if (this._resyncTimerId) {
            GLib.Source.remove(this._resyncTimerId);
            this._resyncTimerId = 0;
        }
        this._cancellable.cancel();
        this._settings?.disconnectObject(this);
        this._dbusProxy?.disconnectObject(this);
        this._dbusProxy = null;

        for (const player of this._players.values()) {
            player.disconnectObject(this);
            player.destroy();
        }
        this._players.clear();
        this._activePlayer = null;
    }
});

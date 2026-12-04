import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {parseLrc, parseLyclibYaml} from './lrcParser.js';
import {toSimplifiedChinese} from './zhConvert.js';

let _promisified = false;
function ensurePromisified() {
    if (_promisified)
        return;
    _promisified = true;
    Gio._promisify(Gio.File.prototype, 'load_contents_async', 'load_contents_finish');
    Gio._promisify(Gio.File.prototype, 'replace_contents_async', 'replace_contents_finish');
    Gio._promisify(Gio.File.prototype, 'enumerate_children_async', 'enumerate_children_finish');
    Gio._promisify(Gio.FileEnumerator.prototype, 'next_files_async', 'next_files_finish');
    Gio._promisify(Soup.Session.prototype, 'send_and_read_async', 'send_and_read_finish');
}

const LRCLIB_BASE = 'https://lrclib.net/api';
const NETEASE_SEARCH_URL = 'https://music.163.com/api/search/get/web';
const NETEASE_LYRIC_URL = 'https://music.163.com/api/song/lyric';
const NETEASE_HEADERS = {
    'Referer': 'https://music.163.com/',
    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
};

const NEGATIVE_CACHE_TTL_US = 10 * 60 * 1_000_000;
const MAX_MEM_CACHE_ENTRIES = 100;
const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const LRC_TAG_STRIP_RE = /\[[^\]]*\]|<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;

/**
 * Returns true if text contains any CJK (Chinese, Japanese, Korean) character.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function containsCjk(text) {
    return typeof text === 'string' && CJK_RE.test(text);
}

/**
 * Clean common streaming suffixes (e.g. "(Official Video)", "- Remastered")
 * for fallback lyric searches.
 *
 * @param {string} title
 * @returns {string}
 */
export function cleanTrackTitle(title) {
    return title
        .replace(/\s*[\[(](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video)|lyrics?|hd|4k|(?:\d{4}\s+)?remaster(?:ed)?(?:\s*\d{4})?|live(?:\s+at\s+[^\])]+)?|feat\.?[^\])]*|ft\.?[^\])]*)[\])]/gi, '')
        .replace(/\s*-\s*(?:(?:\d{4}\s+)?remaster(?:ed)?(?:\s*\d{4})?|radio\s*edit|single\s*version|album\s*version)\b.*$/i, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function sanitizeFilename(name) {
    return name.replace(/[\\/:*?"<>|]/g, '_').trim();
}

function expandHomePath(rawPath) {
    const trimmed = rawPath.trim();
    if (!trimmed)
        return '';
    if (trimmed === '~')
        return GLib.get_home_dir();
    if (trimmed.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), trimmed.slice(2)]);
    return trimmed;
}

function hashKey(cacheKey) {
    return GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, cacheKey, -1);
}

function isCjkTrack(track) {
    return containsCjk(track?.title) || containsCjk(track?.artist);
}

function hasCjkTextInRawLyrics(syncedLyrics, plainLyrics) {
    const raw = `${syncedLyrics || ''}\n${plainLyrics || ''}`.replace(LRC_TAG_STRIP_RE, '');
    return containsCjk(raw);
}

export function hasCjkLyricsResult(result) {
    if (!result)
        return false;
    if (result.status === 'synced')
        return result.lines.some(line => containsCjk(line.text));
    if (result.status === 'plain')
        return containsCjk(result.plainLyrics);
    return false;
}

function normalizeForMatch(text) {
    return toSimplifiedChinese(cleanTrackTitle(String(text || ''))).toLowerCase();
}

/**
 * Score a candidate track against target metadata. Returns null if clearly mismatched.
 */
function scoreTrackCandidate(candidateTitle, candidateArtist, candidateDurationSec, targetTitle, targetArtist, targetDurationSec) {
    const normTargetTitle = normalizeForMatch(targetTitle);
    const normTargetArtist = toSimplifiedChinese(targetArtist || '').toLowerCase();
    const normCandTitle = normalizeForMatch(candidateTitle);
    const normCandArtist = toSimplifiedChinese(candidateArtist || '').toLowerCase();

    if (!normCandTitle)
        return null;

    let score = 0;
    let exactTitle = false;

    if (normCandTitle === normTargetTitle) {
        score += 50;
        exactTitle = true;
    } else if (normTargetTitle.length >= 2 && normCandTitle.length >= 2 &&
        (normCandTitle.includes(normTargetTitle) || normTargetTitle.includes(normCandTitle))) {
        score += 15;
    } else {
        score -= 30;
    }

    let artistMatched = false;
    if (normTargetArtist) {
        if (normCandArtist === normTargetArtist) {
            score += 45;
            artistMatched = true;
        } else if (normCandArtist && (normCandArtist.includes(normTargetArtist) || normTargetArtist.includes(normCandArtist))) {
            score += 20;
            artistMatched = true;
        } else {
            score -= exactTitle ? 10 : 45;
        }
    }

    if (targetDurationSec > 0 && Number.isFinite(Number(candidateDurationSec)) && Number(candidateDurationSec) > 0) {
        const diff = Math.abs(Number(candidateDurationSec) - targetDurationSec);
        if (diff > 25)
            return null;
        score -= diff * 2;

        // Avoid matching short-title false positives when neither artist nor close duration matches.
        if (!artistMatched && normTargetTitle.length < 2 && diff > 6)
            return null;
    } else if (!exactTitle && !artistMatched) {
        return null;
    }

    return score;
}

/**
 * Picks the best matching LRCLIB search candidate, preferring CJK lyrics for CJK tracks.
 *
 * @param {Array<object>} items
 * @param {string} title
 * @param {string} artist
 * @param {number} durationSec
 * @returns {object | null}
 */
export function pickBestSearchResult(items, title, artist, durationSec) {
    if (!Array.isArray(items) || items.length === 0)
        return null;

    const wantCjk = containsCjk(title) || containsCjk(artist);
    let best = null;
    let bestScore = -Infinity;

    for (const item of items) {
        if (!item || item.instrumental)
            continue;
        if (!item.syncedLyrics && !item.plainLyrics)
            continue;

        const baseScore = scoreTrackCandidate(
            item.trackName,
            item.artistName,
            item.duration,
            title,
            artist,
            durationSec);
        if (baseScore === null)
            continue;

        let score = baseScore;
        if (item.syncedLyrics)
            score += 100;

        if (wantCjk) {
            if (hasCjkTextInRawLyrics(item.syncedLyrics, item.plainLyrics))
                score += 80;
            else
                score -= 60;
        }

        if (score > bestScore) {
            bestScore = score;
            best = item;
        }
    }

    return best;
}

/**
 * Ranks NetEase song search results in descending match quality.
 *
 * @param {Array<object>} songs
 * @param {string} title
 * @param {string} artist
 * @param {number} durationSec
 * @returns {Array<object>}
 */
export function rankNeteaseSongs(songs, title, artist, durationSec) {
    if (!Array.isArray(songs) || songs.length === 0)
        return [];

    const scored = [];
    for (const song of songs) {
        if (!song || !song.id || !song.name)
            continue;

        const artistName = Array.isArray(song.artists)
            ? song.artists.map(a => a?.name).filter(Boolean).join(', ')
            : '';
        const songDurationSec = Number(song.duration) > 0
            ? Math.round(Number(song.duration) / 1000)
            : 0;

        const score = scoreTrackCandidate(
            song.name,
            artistName,
            songDurationSec,
            title,
            artist,
            durationSec);
        if (score !== null)
            scored.push({song, score});
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map(entry => entry.song);
}

/**
 * Score a local YAML lyric file's metadata against the playing track.
 * Returns null if the file belongs to a different track.
 *
 * @param {object} metadata
 * @param {object} track
 * @returns {number | null}
 */
export function scoreLocalYamlMatch(metadata, track) {
    if (!metadata || !track?.title)
        return null;

    const targetTitle = normalizeForMatch(track.title);
    const targetArtist = toSimplifiedChinese(track.artist || '').toLowerCase();
    if (!targetTitle)
        return null;

    const metaTitleRaw = String(metadata.title || '').trim();
    const metaArtistRaw = String(metadata.artist || '').trim();
    const metaAlbumRaw = String(metadata.album || '').trim();

    const titleSegments = metaTitleRaw
        ? metaTitleRaw.split(/\s+[-—–]\s+/).map(s => normalizeForMatch(s)).filter(Boolean)
        : [];
    const metaFullTitle = normalizeForMatch(metaTitleRaw);
    const metaAlbum = normalizeForMatch(metaAlbumRaw);

    let score = 0;
    let titleMatched = false;

    if (metaFullTitle && metaFullTitle === targetTitle) {
        score += 60;
        titleMatched = true;
    } else if (titleSegments.includes(targetTitle)) {
        score += 55;
        titleMatched = true;
    } else if (metaAlbum && metaAlbum === targetTitle) {
        score += 45;
        titleMatched = true;
    } else if (targetTitle.length >= 2 &&
        (metaFullTitle.includes(targetTitle) || targetTitle.includes(metaFullTitle))) {
        score += 20;
        titleMatched = true;
    }

    if (!titleMatched)
        return null;

    const metaDurationSec = Number(metadata.durationMs) > 0
        ? Math.round(Number(metadata.durationMs) / 1000)
        : 0;
    if (track.durationSec > 0 && metaDurationSec > 0) {
        const diff = Math.abs(track.durationSec - metaDurationSec);
        if (diff > 30)
            return null;
        score -= diff;
    }

    if (targetArtist) {
        const haystack = toSimplifiedChinese(`${metaArtistRaw} ${metaTitleRaw}`).toLowerCase();
        const primaryArtist = targetArtist.split(',')[0]?.trim() || targetArtist;
        if (primaryArtist && haystack.includes(primaryArtist))
            score += 30;
    }

    return score;
}

export class LyricsProvider {
    constructor(settings) {
        ensurePromisified();

        this._settings = settings;
        this._memCache = new Map();
        this._negativeCache = new Map();
        this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'topbar-lyrics']);
        this._session = new Soup.Session({
            timeout: 10,
            user_agent: 'TopbarLyrics-GNOME/1.0 (https://github.com/reactwindd/topbar-lyrics)',
        });
    }

    get cacheDir() {
        return this._cacheDir;
    }

    /**
     * Fetch parsed lyrics for a track.
     *
     * @param {object} track
     * @param {Gio.Cancellable} cancellable
     * @param {boolean} [forceRefresh=false]
     * @returns {Promise<{
     *   status: 'synced' | 'plain' | 'none',
     *   lines: Array<{ timeMs: number, text: string }>,
     *   offsetMs: number,
     *   plainLyrics: string,
     *   source: string,
     * }>}
     */
    async getLyrics(track, cancellable, forceRefresh = false) {
        if (!track || !track.title)
            return this._emptyResult('none');

        const {cacheKey} = track;
        const mode = this._settings.get_string('lyrics-provider-mode');

        if (!forceRefresh) {
            const cached = this._memCache.get(cacheKey);
            if (cached && !this._shouldBypassCacheForMode(track, cached, mode))
                return cached;

            const negTimestamp = this._negativeCache.get(cacheKey);
            if (negTimestamp && (GLib.get_monotonic_time() - negTimestamp) < NEGATIVE_CACHE_TTL_US)
                return this._emptyResult('none');
        } else {
            this._memCache.delete(cacheKey);
            this._negativeCache.delete(cacheKey);
        }

        // 1. Check local sidecar or configured local .lrc / .yaml directory (including ~/.lrc).
        const localResult = await this._tryLocalLyrics(track, cancellable);
        if (localResult) {
            this._storeMemCache(cacheKey, localResult);
            return localResult;
        }

        // 2. Check disk cache unless forcing refresh or stale relative to provider mode.
        if (!forceRefresh) {
            const diskResult = await this._readDiskCache(cacheKey, cancellable);
            if (diskResult && !this._shouldBypassCacheForMode(track, diskResult, mode)) {
                this._storeMemCache(cacheKey, diskResult);
                return diskResult;
            }
        }

        // 3. Query online providers based on user-configured priority.
        if (this._settings.get_boolean('enable-online-lyrics')) {
            const onlineResult = await this._fetchOnlineLyrics(track, mode, cancellable);
            if (onlineResult) {
                this._storeMemCache(cacheKey, onlineResult);
                await this._writeDiskCache(cacheKey, onlineResult, cancellable);
                return onlineResult;
            }
        }

        this._negativeCache.set(cacheKey, GLib.get_monotonic_time());
        return this._emptyResult('none');
    }

    _shouldBypassCacheForMode(track, result, mode) {
        if (!result || result.source.startsWith('local'))
            return false;

        if (mode === 'lrclib-only' && !result.source.includes('LRCLIB'))
            return true;
        if (mode === 'netease-only' && !result.source.includes('NetEase'))
            return true;

        // Upgrade non-CJK cached LRCLIB results on CJK tracks (e.g. English translation for Chinese songs).
        if ((mode === 'auto' || mode === 'netease-first') &&
            isCjkTrack(track) &&
            result.source.includes('LRCLIB') &&
            !hasCjkLyricsResult(result))
            return true;

        return false;
    }

    clearCache() {
        this._memCache.clear();
        this._negativeCache.clear();

        const dir = Gio.File.new_for_path(this._cacheDir);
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
                const child = dir.get_child(info.get_name());
                if (child.delete(null))
                    removed += 1;
            }
            enumerator.close(null);
        } catch (e) {
            logError(e, '[TopbarLyrics] Failed to clear disk cache');
        }
        return removed;
    }

    _emptyResult(source) {
        return {
            status: 'none',
            lines: [],
            offsetMs: 0,
            plainLyrics: '',
            source,
        };
    }

    _buildResult(syncedLyrics, plainLyrics, source) {
        const parsed = syncedLyrics ? parseLrc(syncedLyrics) : {lines: [], offsetMs: 0};
        if (parsed.lines.length > 0) {
            return {
                status: 'synced',
                lines: parsed.lines,
                offsetMs: parsed.offsetMs,
                plainLyrics: plainLyrics || '',
                source,
            };
        }

        const cleanPlain = (plainLyrics || '').trim();
        if (cleanPlain) {
            return {
                status: 'plain',
                lines: [],
                offsetMs: 0,
                plainLyrics: cleanPlain,
                source,
            };
        }

        return null;
    }

    _storeMemCache(cacheKey, result) {
        if (this._memCache.has(cacheKey))
            this._memCache.delete(cacheKey);
        this._memCache.set(cacheKey, result);
        if (this._memCache.size > MAX_MEM_CACHE_ENTRIES) {
            const oldestKey = this._memCache.keys().next().value;
            this._memCache.delete(oldestKey);
        }
    }

    _buildYamlResult(yamlText, source) {
        const parsed = parseLyclibYaml(yamlText);
        if (parsed.metadata.instrumental)
            return null;
        if (parsed.lines.length > 0) {
            return {
                status: 'synced',
                lines: parsed.lines,
                offsetMs: 0,
                plainLyrics: parsed.plainLyrics || '',
                source,
                _metadata: parsed.metadata,
            };
        }
        if (parsed.plainLyrics) {
            return {
                status: 'plain',
                lines: [],
                offsetMs: 0,
                plainLyrics: parsed.plainLyrics,
                source,
                _metadata: parsed.metadata,
            };
        }
        return null;
    }

    async _loadTextFile(path, cancellable) {
        const file = Gio.File.new_for_path(path);
        try {
            const [contents] = await file.load_contents_async(cancellable);
            return new TextDecoder('utf-8').decode(contents);
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                console.debug(`[TopbarLyrics] Could not read ${path}: ${e.message}`);
            return null;
        }
    }

    async _tryLocalFile(path, cancellable) {
        const text = await this._loadTextFile(path, cancellable);
        if (!text)
            return null;

        const lower = path.toLowerCase();
        if (lower.endsWith('.yaml') || lower.endsWith('.yml')) {
            const built = this._buildYamlResult(text, 'local YAML');
            if (!built)
                return null;
            const {_metadata, ...result} = built;
            return result;
        }

        return this._buildResult(text, text, 'local');
    }

    async _scanYamlDirectory(dirPath, track, cancellable) {
        const dir = Gio.File.new_for_path(dirPath);
        let enumerator;
        try {
            enumerator = await dir.enumerate_children_async(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE,
                GLib.PRIORITY_DEFAULT,
                cancellable);
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            return null;
        }

        const yamlPaths = [];
        try {
            while (true) {
                const infos = await enumerator.next_files_async(32, GLib.PRIORITY_DEFAULT, cancellable);
                if (!infos || infos.length === 0)
                    break;
                for (const info of infos) {
                    const name = info.get_name();
                    const lower = name.toLowerCase();
                    if (lower.endsWith('.yaml') || lower.endsWith('.yml'))
                        yamlPaths.push(GLib.build_filenamev([dirPath, name]));
                }
            }
        } finally {
            try {
                enumerator.close(null);
            } catch (_e) {
                // Ignore close errors.
            }
        }

        let bestResult = null;
        let bestScore = -Infinity;

        for (const yamlPath of yamlPaths) {
            const text = await this._loadTextFile(yamlPath, cancellable);
            if (!text)
                continue;

            const built = this._buildYamlResult(text, 'local YAML');
            if (!built)
                continue;

            const score = scoreLocalYamlMatch(built._metadata, track);
            if (score !== null && score > bestScore) {
                bestScore = score;
                const {_metadata, ...result} = built;
                bestResult = result;
            }
        }

        return bestResult;
    }

    async _tryLocalLyrics(track, cancellable) {
        const sidecarPaths = [];

        if (track.url && track.url.startsWith('file://')) {
            try {
                const audioFile = Gio.File.new_for_uri(track.url);
                const audioPath = audioFile.get_path();
                if (audioPath) {
                    const dotIdx = audioPath.lastIndexOf('.');
                    const basePath = dotIdx > audioPath.lastIndexOf('/') ? audioPath.slice(0, dotIdx) : audioPath;
                    sidecarPaths.push(`${basePath}.lrc`, `${basePath}.yaml`, `${basePath}.yml`);
                }
            } catch (e) {
                console.debug(`[TopbarLyrics] Invalid file URI ${track.url}: ${e.message}`);
            }
        }

        for (const path of sidecarPaths) {
            const found = await this._tryLocalFile(path, cancellable);
            if (found)
                return found;
        }

        const localDirs = [];
        const customDir = expandHomePath(this._settings.get_string('local-lyrics-dir'));
        if (customDir)
            localDirs.push(customDir);

        const defaultDir = GLib.build_filenamev([GLib.get_home_dir(), '.lrc']);
        if (!localDirs.includes(defaultDir))
            localDirs.push(defaultDir);

        const safeTitle = sanitizeFilename(track.title);
        const safeArtist = sanitizeFilename(track.artist);
        const simpTitle = sanitizeFilename(toSimplifiedChinese(track.title));
        const simpArtist = sanitizeFilename(toSimplifiedChinese(track.artist));
        const extensions = ['lrc', 'yaml', 'yml'];

        for (const dirPath of localDirs) {
            const candidateSet = new Set();
            const titleVariants = [...new Set([safeTitle, simpTitle].filter(Boolean))];
            const artistVariants = [...new Set([safeArtist, simpArtist].filter(Boolean))];

            for (const ext of extensions) {
                for (const titleVar of titleVariants) {
                    for (const artistVar of artistVariants)
                        candidateSet.add(GLib.build_filenamev([dirPath, `${artistVar} - ${titleVar}.${ext}`]));
                    candidateSet.add(GLib.build_filenamev([dirPath, `${titleVar}.${ext}`]));
                }
            }

            for (const path of candidateSet) {
                const found = await this._tryLocalFile(path, cancellable);
                if (found)
                    return found;
            }

            const matchedYaml = await this._scanYamlDirectory(dirPath, track, cancellable);
            if (matchedYaml)
                return matchedYaml;
        }

        return null;
    }

    async _readDiskCache(cacheKey, cancellable) {
        const path = GLib.build_filenamev([this._cacheDir, `${hashKey(cacheKey)}.json`]);
        const file = Gio.File.new_for_path(path);
        try {
            const [contents] = await file.load_contents_async(cancellable);
            const data = JSON.parse(new TextDecoder('utf-8').decode(contents));
            return this._buildResult(data.syncedLyrics, data.plainLyrics, `${data.source || 'cache'} (cached)`);
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            return null;
        }
    }

    async _writeDiskCache(cacheKey, result, cancellable) {
        if (!result || result.status === 'none')
            return;

        try {
            GLib.mkdir_with_parents(this._cacheDir, 0o755);
            const path = GLib.build_filenamev([this._cacheDir, `${hashKey(cacheKey)}.json`]);
            const file = Gio.File.new_for_path(path);

            let syncedLyrics = '';
            if (result.status === 'synced') {
                const header = result.offsetMs ? `[offset:${result.offsetMs}]\n` : '';
                const body = result.lines.map(line => {
                    const mins = Math.floor(line.timeMs / 60000);
                    const secs = Math.floor((line.timeMs % 60000) / 1000);
                    const centis = Math.floor((line.timeMs % 1000) / 10);
                    return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}.${centis.toString().padStart(2, '0')}]${line.text}`;
                }).join('\n');
                syncedLyrics = `${header}${body}`;
            }

            const payload = JSON.stringify({
                syncedLyrics,
                plainLyrics: result.plainLyrics,
                source: result.source,
                fetchedAt: Date.now(),
            });

            const bytes = new TextEncoder().encode(payload);
            await file.replace_contents_async(
                bytes,
                null,
                false,
                Gio.FileCreateFlags.REPLACE_DESTINATION,
                cancellable);
        } catch (e) {
            if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.debug(`[TopbarLyrics] Failed to write cache: ${e.message}`);
        }
    }

    async _fetchJson(url, cancellable, headers = null) {
        const msg = Soup.Message.new('GET', url);
        if (headers) {
            const reqHeaders = msg.get_request_headers();
            for (const [key, value] of Object.entries(headers))
                reqHeaders.append(key, value);
        }

        const bytes = await this._session.send_and_read_async(
            msg,
            GLib.PRIORITY_DEFAULT,
            cancellable);

        if (msg.get_status() !== Soup.Status.OK)
            return null;

        const text = new TextDecoder('utf-8').decode(bytes.get_data());
        return JSON.parse(text);
    }

    _buildQuery(params) {
        const parts = [];
        for (const [key, value] of Object.entries(params)) {
            if (value !== undefined && value !== null && String(value).trim() !== '')
                parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value).trim())}`);
        }
        return parts.join('&');
    }

    _isAcceptableSynced(track, result) {
        if (!result || result.status !== 'synced')
            return false;
        if (isCjkTrack(track) && !hasCjkLyricsResult(result))
            return false;
        return true;
    }

    _pickBetterResult(track, first, second) {
        if (!first)
            return second;
        if (!second)
            return first;

        const wantCjk = isCjkTrack(track);
        const firstScore = (first.status === 'synced' ? 10 : 1) +
            (wantCjk && hasCjkLyricsResult(first) ? 20 : 0);
        const secondScore = (second.status === 'synced' ? 10 : 1) +
            (wantCjk && hasCjkLyricsResult(second) ? 20 : 0);

        return secondScore > firstScore ? second : first;
    }

    async _fetchOnlineLyrics(track, mode, cancellable) {
        if (mode === 'lrclib-only')
            return this._fetchFromLrclib(track, cancellable);
        if (mode === 'netease-only')
            return this._fetchFromNetease(track, cancellable);

        const providers = mode === 'netease-first'
            ? [this._fetchFromNetease.bind(this), this._fetchFromLrclib.bind(this)]
            : [this._fetchFromLrclib.bind(this), this._fetchFromNetease.bind(this)];

        let bestFallback = null;
        for (const fetchFn of providers) {
            const candidate = await fetchFn(track, cancellable);
            if (this._isAcceptableSynced(track, candidate))
                return candidate;
            bestFallback = this._pickBetterResult(track, bestFallback, candidate);
        }

        return bestFallback;
    }

    async _fetchFromLrclib(track, cancellable) {
        const cleanTitle = cleanTrackTitle(track.title);
        const primaryArtist = track.artist.split(',')[0]?.trim() || track.artist;
        const wantCjk = isCjkTrack(track);

        let bestFallback = null;

        // 1. Exact lookup when artist is known.
        if (primaryArtist) {
            const getQuery = this._buildQuery({
                track_name: track.title,
                artist_name: primaryArtist,
                album_name: track.album,
                duration: track.durationSec > 0 ? track.durationSec : undefined,
            });
            try {
                const item = await this._fetchJson(`${LRCLIB_BASE}/get?${getQuery}`, cancellable);
                if (item && !item.instrumental) {
                    const built = this._buildResult(item.syncedLyrics, item.plainLyrics, 'LRCLIB');
                    if (built?.status === 'synced' && (!wantCjk || hasCjkLyricsResult(built)))
                        return built;
                    bestFallback = this._pickBetterResult(track, bestFallback, built);
                }
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;
            }
        }

        // 2. Fuzzy search fallback (handles YouTube Music suffixes, Traditional/Simplified variants, etc.).
        const baseTitle = cleanTrackTitle(track.title) || track.title;
        const simpTitle = toSimplifiedChinese(baseTitle);
        const simpArtist = toSimplifiedChinese(primaryArtist);

        const searchCandidates = [];
        const pushUniqueQuery = params => {
            const q = this._buildQuery(params);
            if (q && !searchCandidates.includes(q))
                searchCandidates.push(q);
        };

        if (primaryArtist)
            pushUniqueQuery({track_name: baseTitle, artist_name: primaryArtist});
        if (simpArtist && (simpTitle !== baseTitle || simpArtist !== primaryArtist))
            pushUniqueQuery({track_name: simpTitle, artist_name: simpArtist});
        pushUniqueQuery({q: primaryArtist ? `${baseTitle} ${primaryArtist}` : baseTitle});
        if (simpTitle !== baseTitle || simpArtist !== primaryArtist)
            pushUniqueQuery({q: simpArtist ? `${simpTitle} ${simpArtist}` : simpTitle});

        for (const query of searchCandidates) {
            try {
                const items = await this._fetchJson(`${LRCLIB_BASE}/search?${query}`, cancellable);
                const picked = pickBestSearchResult(
                    items,
                    cleanTitle || track.title,
                    primaryArtist,
                    track.durationSec);
                if (picked) {
                    const built = this._buildResult(picked.syncedLyrics, picked.plainLyrics, 'LRCLIB');
                    if (built?.status === 'synced' && (!wantCjk || hasCjkLyricsResult(built)))
                        return built;
                    bestFallback = this._pickBetterResult(track, bestFallback, built);
                }
            } catch (e) {
                if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw e;
                console.debug(`[TopbarLyrics] LRCLIB search error: ${e.message}`);
            }
        }

        return bestFallback;
    }

    async _fetchFromNetease(track, cancellable) {
        const cleanTitle = cleanTrackTitle(track.title) || track.title;
        const primaryArtist = track.artist.split(',')[0]?.trim() || track.artist;
        const query = primaryArtist ? `${cleanTitle} ${primaryArtist}` : cleanTitle;

        try {
            const searchQuery = this._buildQuery({
                s: query,
                type: 1,
                offset: 0,
                total: 'true',
                limit: 10,
            });
            const searchResp = await this._fetchJson(
                `${NETEASE_SEARCH_URL}?${searchQuery}`,
                cancellable,
                NETEASE_HEADERS);

            const songs = searchResp?.result?.songs;
            const ranked = rankNeteaseSongs(songs, cleanTitle, primaryArtist, track.durationSec);

            let fallbackPlain = null;
            for (const song of ranked.slice(0, 3)) {
                const lyricQuery = this._buildQuery({
                    id: song.id,
                    lv: 1,
                    kv: 1,
                    tv: -1,
                });
                const lyricResp = await this._fetchJson(
                    `${NETEASE_LYRIC_URL}?${lyricQuery}`,
                    cancellable,
                    NETEASE_HEADERS);

                const rawLrc = lyricResp?.lrc?.lyric;
                if (!rawLrc)
                    continue;

                const built = this._buildResult(rawLrc, rawLrc, 'NetEase');
                if (built?.status === 'synced')
                    return built;
                if (built && !fallbackPlain)
                    fallbackPlain = built;
            }

            return fallbackPlain;
        } catch (e) {
            if (e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw e;
            console.debug(`[TopbarLyrics] NetEase search error: ${e.message}`);
            return null;
        }
    }

    destroy() {
        this._session?.abort();
        this._session = null;
        this._memCache.clear();
        this._negativeCache.clear();
    }
}

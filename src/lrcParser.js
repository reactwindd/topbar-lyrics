/**
 * Pure LRC lyric parser and MPRIS track metadata helpers.
 */

const LINE_TAG_RE = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?(?::(\d{2})(?:[.:](\d{1,3}))?)?\]/g;
const OFFSET_TAG_RE = /^\[offset:([+-]?\d+)\]$/i;
const INLINE_WORD_TAG_RE = /<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g;
const INSTRUMENTAL_SYMBOL_RE = /^[♪♫♬🎵🎶~～\-–—•·.。\s]*$/;
const INSTRUMENTAL_LABEL_RE = /^[\[(（【]?\s*(?:instrumental|music|interlude|间奏|間奏|前奏|尾奏|純音樂|纯音乐)\s*[\])）】]?$/i;
const NETEASE_JSON_LINE_RE = /^\{"t":\d+,"c":\[/;

/**
 * Parse a timestamp capture group into milliseconds.
 * Supports [mm:ss], [mm:ss.xx], [mm:ss.xxx], [mm:ss:xx], and [hh:mm:ss.xx].
 *
 * @param {RegExpExecArray} match
 * @returns {number}
 */
function parseTimestampMs(match) {
    if (match[4] !== undefined) {
        const hours = Number.parseInt(match[1], 10);
        const mins = Number.parseInt(match[2], 10);
        const secs = Number.parseInt(match[4], 10);
        const frac = parseFractionMs(match[5]);
        return ((hours * 3600) + (mins * 60) + secs) * 1000 + frac;
    }

    const mins = Number.parseInt(match[1], 10);
    const secs = Number.parseInt(match[2], 10);
    const frac = parseFractionMs(match[3]);
    return ((mins * 60) + secs) * 1000 + frac;
}

/**
 * Convert fractional seconds string (.5, .52, .520) into milliseconds.
 *
 * @param {string | undefined} rawFrac
 * @returns {number}
 */
function parseFractionMs(rawFrac) {
    if (!rawFrac)
        return 0;
    if (rawFrac.length === 1)
        return Number.parseInt(rawFrac, 10) * 100;
    if (rawFrac.length === 2)
        return Number.parseInt(rawFrac, 10) * 10;
    return Number.parseInt(rawFrac.slice(0, 3), 10);
}

/**
 * Parse LRC text into sorted timed lyric entries.
 * Empty timestamped lines (e.g. instrumental breaks) are preserved with text: ''.
 *
 * @param {string} lrcText
 * @returns {{ lines: Array<{ timeMs: number, text: string }>, offsetMs: number }}
 */
export function parseLrc(lrcText) {
    if (typeof lrcText !== 'string' || !lrcText.trim())
        return {lines: [], offsetMs: 0};

    let offsetMs = 0;
    const rawEntries = [];

    for (const rawLine of lrcText.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed)
            continue;

        const offsetMatch = OFFSET_TAG_RE.exec(trimmed);
        if (offsetMatch) {
            offsetMs = Number.parseInt(offsetMatch[1], 10) || 0;
            continue;
        }

        const timestamps = [];
        let lastIndex = 0;
        LINE_TAG_RE.lastIndex = 0;

        let match;
        while ((match = LINE_TAG_RE.exec(trimmed)) !== null) {
            // Only treat leading or chained tags before lyric text as line timestamps.
            if (match.index !== lastIndex && trimmed.slice(lastIndex, match.index).trim() !== '')
                break;
            timestamps.push(parseTimestampMs(match));
            lastIndex = LINE_TAG_RE.lastIndex;
        }

        if (timestamps.length === 0)
            continue;

        const text = trimmed
            .slice(lastIndex)
            .replace(INLINE_WORD_TAG_RE, '')
            .replace(/\s+/g, ' ')
            .trim();

        if (NETEASE_JSON_LINE_RE.test(text))
            continue;

        for (const timeMs of timestamps)
            rawEntries.push({timeMs, text});
    }

    rawEntries.sort((a, b) => a.timeMs - b.timeMs);

    // Deduplicate identical consecutive timestamps, keeping non-empty text if present.
    const lines = [];
    for (const entry of rawEntries) {
        const prev = lines[lines.length - 1];
        if (prev && prev.timeMs === entry.timeMs) {
            if (!prev.text && entry.text)
                prev.text = entry.text;
            continue;
        }
        lines.push(entry);
    }

    return {lines, offsetMs};
}

/**
 * Returns true if a lyric text represents an empty line or instrumental marker.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isInstrumentalText(text) {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed)
        return true;
    return INSTRUMENTAL_SYMBOL_RE.test(trimmed) || INSTRUMENTAL_LABEL_RE.test(trimmed);
}

/**
 * Filter parsed LRC lines according to whether instrumental breaks should be shown.
 *
 * @param {Array<{ timeMs: number, text: string }>} lines
 * @param {boolean} showInstrumental
 * @returns {Array<{ timeMs: number, text: string }>}
 */
export function getDisplayLines(lines, showInstrumental) {
    if (!Array.isArray(lines) || lines.length === 0)
        return [];
    if (showInstrumental)
        return lines;
    return lines.filter(line => !isInstrumentalText(line.text));
}

/**
 * Binary-search the active lyric line index for a playback position (in ms).
 * Returns -1 when position is before the first timestamp.
 *
 * @param {Array<{ timeMs: number, text: string }>} lines
 * @param {number} positionMs
 * @returns {number}
 */
export function findActiveLineIndex(lines, positionMs) {
    if (!Array.isArray(lines) || lines.length === 0 || positionMs < lines[0].timeMs)
        return -1;

    let low = 0;
    let high = lines.length - 1;
    let result = 0;

    while (low <= high) {
        const mid = (low + high) >> 1;
        if (lines[mid].timeMs <= positionMs) {
            result = mid;
            low = mid + 1;
        } else {
            high = mid - 1;
        }
    }

    return result;
}

/**
 * Format milliseconds as m:ss for display in the popover.
 *
 * @param {number} ms
 * @returns {string}
 */
export function formatTimeMs(ms) {
    const totalSeconds = Math.max(0, Math.floor(ms / 1000));
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
}

/**
 * Unpack GLib.Variant-wrapped or plain JS MPRIS Metadata into normalized track info.
 *
 * @param {Record<string, any> | null | undefined} rawMetadata
 * @returns {{
 *   title: string,
 *   artist: string,
 *   album: string,
 *   durationSec: number,
 *   trackId: string,
 *   url: string,
 *   cacheKey: string,
 * } | null}
 */
export function extractTrackInfo(rawMetadata) {
    if (!rawMetadata || typeof rawMetadata !== 'object')
        return null;

    const unpacked = {};
    for (const [key, value] of Object.entries(rawMetadata))
        unpacked[key] = typeof value?.deepUnpack === 'function' ? value.deepUnpack() : value;

    const rawTitle = typeof unpacked['xesam:title'] === 'string'
        ? unpacked['xesam:title'].trim()
        : '';
    if (!rawTitle)
        return null;

    let artist = '';
    const rawArtist = unpacked['xesam:artist'];
    if (Array.isArray(rawArtist)) {
        artist = rawArtist
            .filter(a => typeof a === 'string' && a.trim())
            .map(a => a.trim().replace(/\s*-\s*Topic$/i, ''))
            .join(', ');
    } else if (typeof rawArtist === 'string') {
        artist = rawArtist.trim().replace(/\s*-\s*Topic$/i, '');
    }

    const album = typeof unpacked['xesam:album'] === 'string'
        ? unpacked['xesam:album'].trim()
        : '';

    const rawLength = Number(unpacked['mpris:length'] ?? 0);
    const durationSec = Number.isFinite(rawLength) && rawLength > 0
        ? Math.round(rawLength / 1_000_000)
        : 0;

    const trackId = typeof unpacked['mpris:trackid'] === 'string'
        ? unpacked['mpris:trackid']
        : '';

    const url = typeof unpacked['xesam:url'] === 'string'
        ? unpacked['xesam:url']
        : '';

    const cacheKey = [
        artist.toLowerCase(),
        rawTitle.toLowerCase(),
        durationSec > 0 ? String(durationSec) : '0',
    ].join('||');

    return {
        title: rawTitle,
        artist,
        album,
        durationSec,
        trackId,
        url,
        cacheKey,
    };
}

function unquoteYamlScalar(raw) {
    const trimmed = raw.trim();
    if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'"))
        return trimmed.slice(1, -1).replace(/''/g, "'");
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
        return trimmed.slice(1, -1)
            .replace(/\\n/g, '\n')
            .replace(/\\"/g, '"')
            .replace(/\\\\/g, '\\');
    }
    return trimmed;
}

function splitYamlKeyValue(line) {
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0)
        return null;
    const key = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    return {key, value};
}

function applyYamlLineField(item, keyValueStr) {
    const kv = splitYamlKeyValue(keyValueStr);
    if (!kv)
        return false;

    if (kv.key === 'text')
        item.text = unquoteYamlScalar(kv.value);
    else if (kv.key === 'start_ms')
        item.startMs = Number.parseInt(kv.value, 10);
    else if (kv.key === 'end_ms')
        item.endMs = Number.parseInt(kv.value, 10);
    else if (kv.key === 'words')
        return 'words';

    return true;
}

/**
 * Parse a lyclib-format YAML lyrics file (metadata, lines with start_ms/end_ms, and plain block).
 *
 * @param {string} yamlText
 * @returns {{
 *   metadata: { title: string, artist: string, album: string, durationMs: number, instrumental: boolean },
 *   lines: Array<{ timeMs: number, text: string }>,
 *   plainLyrics: string,
 * }}
 */
export function parseLyclibYaml(yamlText) {
    const metadata = {
        title: '',
        artist: '',
        album: '',
        durationMs: 0,
        instrumental: false,
    };

    if (typeof yamlText !== 'string' || !yamlText.trim())
        return {metadata, lines: [], plainLyrics: ''};

    const rawItems = [];
    const plainLines = [];

    let section = '';
    let lineItemIndent = -1;
    let currentItem = null;
    let inWords = false;
    let wordsIndent = -1;
    let plainIndent = -1;
    let plainBodyIndent = -1;

    const flushItem = () => {
        if (currentItem && Number.isFinite(currentItem.startMs))
            rawItems.push(currentItem);
        currentItem = null;
        inWords = false;
        wordsIndent = -1;
    };

    for (const rawLine of yamlText.split(/\r?\n/)) {
        const indent = rawLine.match(/^ */)[0].length;
        const trimmed = rawLine.trim();

        if (section === 'plain') {
            if (!trimmed) {
                plainLines.push('');
                continue;
            }
            if (indent > plainIndent) {
                if (plainBodyIndent === -1)
                    plainBodyIndent = indent;
                plainLines.push(rawLine.slice(Math.min(indent, plainBodyIndent)));
                continue;
            }
            section = '';
        }

        if (!trimmed || trimmed.startsWith('#'))
            continue;

        if (indent === 0 && !trimmed.startsWith('- ')) {
            flushItem();
            const kv = splitYamlKeyValue(trimmed);
            if (kv?.key === 'metadata' && kv.value === '') {
                section = 'metadata';
                continue;
            }
            if (kv?.key === 'lines' && kv.value === '') {
                section = 'lines';
                lineItemIndent = -1;
                continue;
            }
            if (kv?.key === 'plain') {
                if (kv.value.startsWith('|')) {
                    section = 'plain';
                    plainIndent = indent;
                    plainBodyIndent = -1;
                } else {
                    section = '';
                    plainLines.push(unquoteYamlScalar(kv.value));
                }
                continue;
            }
            section = '';
            continue;
        }

        if (section === 'metadata') {
            const kv = splitYamlKeyValue(trimmed);
            if (!kv)
                continue;
            if (kv.key === 'title')
                metadata.title = unquoteYamlScalar(kv.value);
            else if (kv.key === 'artist')
                metadata.artist = unquoteYamlScalar(kv.value);
            else if (kv.key === 'album')
                metadata.album = unquoteYamlScalar(kv.value);
            else if (kv.key === 'duration_ms')
                metadata.durationMs = Number.parseInt(kv.value, 10) || 0;
            else if (kv.key === 'instrumental')
                metadata.instrumental = unquoteYamlScalar(kv.value).toLowerCase() === 'true';
            continue;
        }

        if (section === 'lines') {
            if (trimmed.startsWith('- ') || trimmed === '-') {
                if (lineItemIndent === -1)
                    lineItemIndent = indent;

                if (indent === lineItemIndent) {
                    flushItem();
                    currentItem = {text: '', startMs: null, endMs: null};
                    const rest = trimmed.slice(2).trim();
                    if (rest) {
                        const fieldRes = applyYamlLineField(currentItem, rest);
                        if (fieldRes === 'words') {
                            inWords = true;
                            wordsIndent = indent;
                        }
                    }
                }
                // Nested "- text:" items belong to words: and are ignored for line-level sync.
                continue;
            }

            if (!currentItem)
                continue;

            if (inWords) {
                if (indent > wordsIndent)
                    continue;
                inWords = false;
            }

            const fieldRes = applyYamlLineField(currentItem, trimmed);
            if (fieldRes === 'words') {
                inWords = true;
                wordsIndent = indent;
            }
        }
    }

    flushItem();
    rawItems.sort((a, b) => a.startMs - b.startMs);

    const lines = [];
    for (let i = 0; i < rawItems.length; i++) {
        const entry = rawItems[i];
        const text = String(entry.text || '').replace(/\s+/g, ' ').trim();
        lines.push({timeMs: Math.max(0, entry.startMs), text});

        if (Number.isFinite(entry.endMs) && entry.endMs > entry.startMs) {
            const nextBoundary = i + 1 < rawItems.length
                ? rawItems[i + 1].startMs
                : metadata.durationMs;
            if (nextBoundary > 0 && (nextBoundary - entry.endMs) >= 3000)
                lines.push({timeMs: entry.endMs, text: ''});
        }
    }

    return {
        metadata,
        lines,
        plainLyrics: plainLines.join('\n').trim(),
    };
}

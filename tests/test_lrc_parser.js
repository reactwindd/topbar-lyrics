import GLib from 'gi://GLib';

import {
    parseLrc,
    parseLyclibYaml,
    findActiveLineIndex,
    formatTimeMs,
    extractTrackInfo,
    isInstrumentalText,
    getDisplayLines,
} from '../src/lrcParser.js';
import {
    cleanTrackTitle,
    containsCjk,
    pickBestSearchResult,
    rankNeteaseSongs,
    scoreLocalYamlMatch,
} from '../src/lyricsProvider.js';
import {toSimplifiedChinese} from '../src/zhConvert.js';

function assertEqual(actual, expected, label) {
    if (actual !== expected) {
        throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
    }
}

function assertDeepEqual(actual, expected, label) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) {
        throw new Error(`${label}: expected ${e}, got ${a}`);
    }
}

// 1. Standard, multi-timestamp, enhanced karaoke tags, offset, and empty instrumental lines
{
    const sample = [
        '[ar:Test Artist]',
        '[offset:+250]',
        '[00:05.50]First <00:05.80>line',
        '[00:10.00][00:30.250]Chorus line',
        '[00:20.00]',
        '[01:02:50]Minute colon fraction',
    ].join('\n');

    const parsed = parseLrc(sample);
    assertEqual(parsed.offsetMs, 250, 'offsetMs');
    assertDeepEqual(parsed.lines, [
        {timeMs: 5500, text: 'First line'},
        {timeMs: 10000, text: 'Chorus line'},
        {timeMs: 20000, text: ''},
        {timeMs: 30250, text: 'Chorus line'},
        {timeMs: 62500, text: 'Minute colon fraction'},
    ], 'parsed.lines');

    assertEqual(findActiveLineIndex(parsed.lines, 0), -1, 'before first line');
    assertEqual(findActiveLineIndex(parsed.lines, 5500), 0, 'exact line 0');
    assertEqual(findActiveLineIndex(parsed.lines, 19999), 1, 'just before line 2');
    assertEqual(findActiveLineIndex(parsed.lines, 20000), 2, 'empty instrumental line');
    assertEqual(findActiveLineIndex(parsed.lines, 99999), 4, 'after last line');
}

// 2. Time formatting
{
    assertEqual(formatTimeMs(0), '0:00', 'formatTimeMs(0)');
    assertEqual(formatTimeMs(65400), '1:05', 'formatTimeMs(65400)');
}

// 3. MPRIS metadata unpacking (GLib.Variant and plain values)
{
    const info = extractTrackInfo({
        'xesam:title': new GLib.Variant('s', 'Midnight City'),
        'xesam:artist': new GLib.Variant('as', ['M83 - Topic']),
        'xesam:album': new GLib.Variant('s', "Hurry Up, We're Dreaming"),
        'mpris:length': new GLib.Variant('x', 243_000_000),
        'mpris:trackid': new GLib.Variant('o', '/org/mpris/MediaPlayer2/Track/1'),
        'xesam:url': new GLib.Variant('s', 'file:///home/user/Music/M83%20-%20Midnight%20City.flac'),
    });

    assertEqual(info.title, 'Midnight City', 'extractTrackInfo title');
    assertEqual(info.artist, 'M83', 'extractTrackInfo strips - Topic');
    assertEqual(info.album, "Hurry Up, We're Dreaming", 'extractTrackInfo album');
    assertEqual(info.durationSec, 243, 'extractTrackInfo durationSec');
    assertEqual(info.cacheKey, 'm83||midnight city||243', 'extractTrackInfo cacheKey');
}

// 4. Title cleanup & LRCLIB search candidate ranking
{
    assertEqual(
        cleanTrackTitle('Numb (Official Music Video) [4K]'),
        'Numb',
        'cleanTrackTitle strips video tags');
    assertEqual(
        cleanTrackTitle('Dreams - 2004 Remaster'),
        'Dreams',
        'cleanTrackTitle strips remaster suffix');

    const picked = pickBestSearchResult([
        {
            trackName: 'Numb (Live)',
            artistName: 'Linkin Park',
            duration: 240,
            syncedLyrics: '[00:01.00]Live',
        },
        {
            trackName: 'Numb',
            artistName: 'Linkin Park',
            duration: 186,
            syncedLyrics: '[00:01.00]Studio',
        },
        {
            trackName: 'Numb',
            artistName: 'Linkin Park',
            duration: 185,
            plainLyrics: 'Plain only',
        },
    ], 'Numb', 'Linkin Park', 185);

    assertEqual(picked?.syncedLyrics, '[00:01.00]Studio', 'pickBestSearchResult picks duration-matched synced lyrics');
}

// 5. Instrumental line filtering toggle
{
    assertEqual(isInstrumentalText(''), true, 'empty line is instrumental');
    assertEqual(isInstrumentalText('♪'), true, 'music symbol is instrumental');
    assertEqual(isInstrumentalText('(间奏)'), true, 'Chinese interlude marker is instrumental');
    assertEqual(isInstrumentalText('Instrumental'), true, 'English instrumental marker is instrumental');
    assertEqual(isInstrumentalText('Turn the music up'), false, 'real lyric with word music is kept');
    assertEqual(isInstrumentalText('留在我身邊'), false, 'Chinese lyric line is kept');

    const lines = parseLrc([
        '[00:10.00]小鎮姑娘',
        '[00:12.50]',
        '[00:14.00]（间奏）',
        '[00:20.00]還記得嗎那年夏天',
    ].join('\n')).lines;

    const withInstrumental = getDisplayLines(lines, true);
    assertEqual(withInstrumental.length, 4, 'showInstrumental=true keeps all 4 entries');
    assertEqual(findActiveLineIndex(withInstrumental, 13000), 1, 'showInstrumental=true lands on empty line');

    const withoutInstrumental = getDisplayLines(lines, false);
    assertDeepEqual(withoutInstrumental, [
        {timeMs: 10000, text: '小鎮姑娘'},
        {timeMs: 20000, text: '還記得嗎那年夏天'},
    ], 'showInstrumental=false keeps only sung lines');
    assertEqual(findActiveLineIndex(withoutInstrumental, 13000), 0, 'showInstrumental=false stays on previous lyric');
    assertEqual(findActiveLineIndex(withoutInstrumental, 16000), 0, 'showInstrumental=false ignores interlude tag');
    assertEqual(findActiveLineIndex(withoutInstrumental, 20000), 1, 'showInstrumental=false advances to next lyric');
}

// 6. CJK preference, NetEase JSON credit skipping, and NetEase song ranking
{
    assertEqual(containsCjk('瞬'), true, 'containsCjk detects Chinese character');
    assertEqual(containsCjk('Small Town Girl'), false, 'containsCjk false on English text');

    const parsedNetease = parseLrc([
        '[00:00.00]{"t":0,"c":[{"tx":"作词 : 郑润泽"}]}',
        '[00:15.20]在某个瞬间',
    ].join('\n'));
    assertDeepEqual(parsedNetease.lines, [
        {timeMs: 15200, text: '在某个瞬间'},
    ], 'parseLrc skips NetEase JSON metadata lines');

    const pickedCjk = pickBestSearchResult([
        {
            trackName: '瞬',
            artistName: '郑润泽',
            duration: 215,
            syncedLyrics: '[00:15.00]In a fleeting moment',
        },
        {
            trackName: '瞬',
            artistName: '郑润泽',
            duration: 215,
            syncedLyrics: '[00:15.00]在某个瞬间',
        },
    ], '瞬', '鄭潤澤', 215);
    assertEqual(pickedCjk?.syncedLyrics, '[00:15.00]在某个瞬间', 'pickBestSearchResult prefers CJK lyrics over English translation');

    const ranked = rankNeteaseSongs([
        {id: 1, name: '瞬 (Cover)', artists: [{name: 'Other'}], duration: 215000},
        {id: 2, name: '瞬', artists: [{name: '郑润泽'}], duration: 215000},
        {id: 3, name: 'Other Song', artists: [{name: '郑润泽'}], duration: 300000},
    ], '瞬', '鄭潤澤', 215);
    assertEqual(ranked[0]?.id, 2, 'rankNeteaseSongs prioritizes exact song + duration match');
}

// 7. lyclib.yaml parsing and local metadata matching
{
    const sampleYaml = [
        "version: '1.0'",
        'metadata:',
        '  title: 瞬 - 郑润泽',
        '  artist: 瞬 — 郑润泽',
        '  album: 瞬',
        '  duration_ms: 284000',
        '  language: z1',
        '  instrumental: false',
        'lines:',
        '- text: 我想 說不清哪天 你就會回來',
        '  start_ms: 20660',
        '  end_ms: 26186',
        '  words:',
        "  - text: '我想 '",
        '    start_ms: 20660',
        "  - text: '說不清哪天 '",
        '    start_ms: 21830',
        '- text: 可太多的思念 卻壓著時鐘轉',
        '  start_ms: 26890',
        '  end_ms: 32057',
        '- text: 喜歡 在夜深人靜 零碎的不堪',
        '  start_ms: 38000',
        '  end_ms: 42000',
        'plain: |-',
        '  我想 說不清哪天 你就會回來',
        '  可太多的思念 卻壓著時鐘轉',
    ].join('\n');

    const parsedYaml = parseLyclibYaml(sampleYaml);
    assertEqual(parsedYaml.metadata.title, '瞬 - 郑润泽', 'yaml metadata title');
    assertEqual(parsedYaml.metadata.album, '瞬', 'yaml metadata album');
    assertEqual(parsedYaml.metadata.durationMs, 284000, 'yaml metadata durationMs');
    assertDeepEqual(parsedYaml.lines, [
        {timeMs: 20660, text: '我想 說不清哪天 你就會回來'},
        {timeMs: 26890, text: '可太多的思念 卻壓著時鐘轉'},
        {timeMs: 32057, text: ''},
        {timeMs: 38000, text: '喜歡 在夜深人靜 零碎的不堪'},
        {timeMs: 42000, text: ''},
    ], 'parseLyclibYaml skips nested words and adds instrumental gap >= 3s');
    assertEqual(
        parsedYaml.plainLyrics,
        '我想 說不清哪天 你就會回來\n可太多的思念 卻壓著時鐘轉',
        'parseLyclibYaml parses plain block');

    const matchScore = scoreLocalYamlMatch(parsedYaml.metadata, {
        title: '瞬',
        artist: '鄭潤澤',
        durationSec: 284,
    });
    assertEqual(matchScore !== null && matchScore > 0, true, 'scoreLocalYamlMatch matches 瞬 (鄭潤澤)');

    const wrongSongScore = scoreLocalYamlMatch(parsedYaml.metadata, {
        title: 'Small Town Girl',
        artist: 'David Tao',
        durationSec: 284,
    });
    assertEqual(wrongSongScore, null, 'scoreLocalYamlMatch rejects unrelated song');
}

// 8. Traditional -> Simplified conversion & cross-script matching
{
    assertEqual(
        toSimplifiedChinese('我想 說不清哪天 你就會回來'),
        '我想 说不清哪天 你就会回来',
        'toSimplifiedChinese converts lyric line');
    assertEqual(
        toSimplifiedChinese('可太多的思念 卻壓著時鐘轉'),
        '可太多的思念 却压着时钟转',
        'toSimplifiedChinese converts 著 -> 着');
    assertEqual(
        toSimplifiedChinese('妳說這只是藉口與憑藉'),
        '你说这只是借口与凭借',
        'toSimplifiedChinese converts 妳 and phrase overrides');
    assertEqual(
        toSimplifiedChinese('小鎮姑娘 - 陶喆'),
        '小镇姑娘 - 陶喆',
        'toSimplifiedChinese converts track title');

    const crossScriptScore = scoreLocalYamlMatch({
        title: '小镇姑娘',
        artist: '陶喆',
        album: '',
        durationMs: 255000,
    }, {
        title: '小鎮姑娘',
        artist: '陶喆',
        durationSec: 255,
    });
    assertEqual(crossScriptScore !== null && crossScriptScore > 50, true, 'cross-script local YAML matching');
}

print('ALL TESTS PASSED');

/*
 * autoskip — пропуск заставок, рекапов, титров и превью в Lampa.
 *
 * Сегмент предлагается только когда источники согласны (или один источник
 * подтверждён голосами). Тайминги: TheIntroDB v4 + IntroHater.
 */
(function () {
    'use strict';

    var VERSION = '1.5.1';

    var LIMITS = {
        overlap: 0.5,             // доля короткого сегмента, чтобы считать источники согласными
        coverage: 0.6,            // короткий сегмент должен покрывать ≥60 % длинного, иначе это расхождение
        min_length: 5,            // сегменты короче не предлагаем: это лого/бамперы
        introdb_submissions: 2,   // минимум отправок TheIntroDB для одиночного сегмента
        introdb_confidence: 0.7,  // высокая confidence TheIntroDB
        introdb_submissions_high: 5, // много отправок TheIntroDB — доверяем и при низкой confidence
        introhater_votes: 2,      // минимум голосов IntroHater для одиночного сегмента
        anime_tolerance: 30,      // допуск episodeLength AniSkip до нашей длительности, сек
        cache_days: 7,            // TTL записи с сегментами
        cache_miss_hours: 6,      // TTL пустой записи: «данных пока нет»
        cache_max: 120,
        retry_tries: 2,           // попытки при сбое источника
        retry_delay: 1500,        // пауза между попытками, мс
        auto_countdown: 4,
        return_countdown: 4,
        request_timeout: 5000
    };

    var CACHE_VERSION = 3;
    var CACHE_PREFIX = 'autoskip_v' + CACHE_VERSION + '_';
    var PREV_CACHE_PREFIX = 'autoskip_v2_';
    var LEGACY_INDEX = 'autoskip_index';
    var BUILTIN_KEY = 'autoskip_builtin';
    var LEGACY_CACHE_RE = /^autoskip_(?:tt\d+|\d+)_s\d+_e\d+$/;

    var TYPES = ['intro', 'recap', 'credits', 'preview'];

    var LABELS = {
        intro: 'Пропустить заставку',
        recap: 'Пропустить рекап',
        credits: 'Пропустить титры',
        preview: 'Пропустить превью'
    };

    // ===== чистые функции: проверяются autoskip.test.cjs =====

    function isNumber(value) {
        return typeof value === 'number' && isFinite(value);
    }

    function parseTheIntroDb(json) {
        var out = [];

        if (!json || typeof json !== 'object') return out;

        TYPES.forEach(function (type) {
            var list = json[type];

            if (!Array.isArray(list) || !list.length) return;

            list.forEach(function (s) {
                if (!s || typeof s !== 'object') return;

                var start = s.start_ms == null ? 0 : Number(s.start_ms) / 1000;
                var end = s.end_ms == null ? null : Number(s.end_ms) / 1000;

                if (!isNumber(start) || start < 0) return;

                // end_ms = 0 значит «сегмента нет», null — открытый конец (титры до конца файла)
                if (end !== null && (!isNumber(end) || end <= start)) return;

                out.push({
                    type: type,
                    start: start,
                    end: end,
                    submissions: isNumber(s.submission_count) && s.submission_count > 0 ? s.submission_count : 0,
                    confidence: isNumber(s.confidence) ? s.confidence : 0
                });
            });
        });

        return out;
    }

    function labelType(label) {
        var l = String(label || '').toLowerCase();

        if (l.indexOf('credit') !== -1 || l === 'ed' || l.indexOf('outro') !== -1) return 'credits';
        if (l.indexOf('recap') !== -1) return 'recap';
        if (l.indexOf('preview') !== -1) return 'preview';
        if (l.indexOf('intro') !== -1) return 'intro';

        return null;
    }

    function parseIntroHater(json) {
        var out = [];

        if (!Array.isArray(json)) return out;

        json.forEach(function (s) {
            if (!s || typeof s !== 'object') return;

            var type = labelType(s.label);
            if (!type) return;

            // start:null у IntroHater — не «начало файла», а мусор; Number(null) === 0
            var start = s.start == null ? NaN : Number(s.start);
            var end = s.end == null ? NaN : Number(s.end);

            if (!isNumber(start) || start < 0 || !isNumber(end) || end <= start) return;

            var votes = Number(s.votes);

            out.push({
                type: type,
                start: start,
                end: end,
                votes: isNumber(votes) && votes > 0 ? votes : 0,
                verified: s.verified === true
            });
        });

        return out;
    }

    var SKIPDB_TYPE_MAP = { intro: 'intro', recap: 'recap', outro: 'credits', preview: 'preview' };

    function parseSkipDb(json) {
        var out = [];

        if (!json || typeof json !== 'object' || !json.segments || typeof json.segments !== 'object') return out;

        Object.keys(SKIPDB_TYPE_MAP).forEach(function (key) {
            var seg = json.segments[key];
            var type = SKIPDB_TYPE_MAP[key];

            if (!seg || typeof seg !== 'object') return;

            var start = Number(seg.start_ms) / 1000;
            var end = Number(seg.end_ms) / 1000;

            if (!isNumber(start) || start < 0 || !isNumber(end) || end <= start) return;

            out.push({
                type: type,
                start: start,
                end: end,
                match: typeof seg.match === 'string' ? seg.match : '',
                confidence: isNumber(seg.confidence) ? seg.confidence : 0
            });
        });

        return out;
    }

    var ANISKIP_TYPE_MAP = { op: 'intro', 'mixed-op': 'intro', ed: 'credits', 'mixed-ed': 'credits', recap: 'recap' };

    // episodeLength=0 отдаёт все варианты релизов; без известной длительности выбрать вариант нельзя
    function parseAniSkip(json, duration) {
        var out = [];

        if (!json || typeof json !== 'object' || json.found !== true || !Array.isArray(json.results)) return out;
        if (!isNumber(duration) || duration <= 0) return out;

        var best = {};

        json.results.forEach(function (r) {
            if (!r || typeof r !== 'object' || !r.interval || typeof r.interval !== 'object') return;

            var type = ANISKIP_TYPE_MAP[r.skipType];
            if (!type) return;

            var start = Number(r.interval.startTime);
            var end = Number(r.interval.endTime);
            var len = Number(r.episodeLength);

            if (!isNumber(start) || start < 0 || !isNumber(end) || end <= start) return;
            if (!isNumber(len) || len <= 0) return;

            var diff = Math.abs(len - duration);

            if (diff > LIMITS.anime_tolerance) return;

            var cur = best[type];

            if (!cur || diff < cur.diff) best[type] = { start: start, end: end, diff: diff };
        });

        Object.keys(best).forEach(function (type) {
            out.push({ type: type, start: best[type].start, end: best[type].end, source: 'aniskip', tier: 6 });
        });

        return out;
    }

    // Два открытых конца (end:null) не считаются согласными — «короткий» интервал бесконечен.
    // Для credits «до конца файла» достаточно одного подтверждённого источника (fallback)
    function overlapRatio(a, b) {
        var aEnd = a.end == null ? Infinity : a.end;
        var bEnd = b.end == null ? Infinity : b.end;

        var start = Math.max(a.start, b.start);
        var end = Math.min(aEnd, bEnd);
        var inter = end - start;

        if (!isFinite(start) || inter <= 0) return 0;

        var shorter = Math.min(aEnd - a.start, bEnd - b.start);

        if (!isFinite(shorter) || shorter <= 0) return 0;

        return inter / shorter;
    }

    function trustedTheIntroDb(seg) {
        return seg.submissions >= LIMITS.introdb_submissions &&
            (seg.confidence >= LIMITS.introdb_confidence || seg.submissions >= LIMITS.introdb_submissions_high);
    }

    function trustedIntroHater(seg) {
        return seg.verified || seg.votes >= LIMITS.introhater_votes;
    }

    function segLen(seg) {
        return (seg.end == null ? Infinity : seg.end) - seg.start;
    }

    function single(cand) {
        return {
            type: cand.type,
            start: Math.round(cand.start),
            end: cand.end == null ? null : Math.round(cand.end),
            source: cand.source,
            tier: cand.tier == null ? null : cand.tier
        };
    }

    // Единая таблица доверия: по ней берутся границы при согласии и порядок fallback.
    // У SkipDB confidence — это качество подгонки по длительности, а не согласие сообщества,
    // поэтому он ранжируется по match, а не по confidence.
    function tierOf(seg, source) {
        if (source === 'theintrodb') {
            if (!trustedTheIntroDb(seg)) return null;
            return seg.confidence >= LIMITS.introdb_confidence ? 2 : 5;
        }

        if (source === 'introhater') {
            if (seg.verified) return 1;
            return seg.votes >= LIMITS.introhater_votes ? 4 : null;
        }

        if (source === 'skipdb') return seg.match === 'out-of-range' ? 7 : 3;
        if (source === 'aniskip') return 6;

        return null;
    }

    // Оставляем одного лучшего кандидата на тип от каждого источника
    function reduceByType(list, source) {
        var best = {};

        (list || []).forEach(function (seg) {
            var tier = tierOf(seg, source);

            if (tier == null) return;

            var cur = best[seg.type];
            var better = !cur || tier < cur.tier || (tier === cur.tier && segLen(seg) > segLen(cur));

            if (better) best[seg.type] = { type: seg.type, start: seg.start, end: seg.end, source: source, tier: tier };
        });

        return Object.keys(best).map(function (key) { return best[key]; });
    }

    // Согласие: пересечение ≥ overlap доли короткого И покрытие ≥ coverage доли длинного.
    // Второе отсекает «усечённые» сегменты (SkipDB 14 с против TheIntroDB 99 с).
    function agree(a, b) {
        if (a.source === b.source) return false;

        var aEnd = a.end == null ? Infinity : a.end;
        var bEnd = b.end == null ? Infinity : b.end;

        var start = Math.max(a.start, b.start);
        var end = Math.min(aEnd, bEnd);
        var inter = end - start;

        if (!isFinite(start) || inter <= 0) return false;

        var shorter = Math.min(aEnd - a.start, bEnd - b.start);
        var longer = Math.max(aEnd - a.start, bEnd - b.start);

        if (shorter <= 0 || !isFinite(longer) || longer <= 0) return false;

        return inter / shorter >= LIMITS.overlap && inter / longer >= LIMITS.coverage;
    }

    function pickForType(group) {
        var best = null;

        group.forEach(function (a) {
            group.forEach(function (b) {
                if (a === b || a.source === b.source || !agree(a, b)) return;

                // Границы — у источника с меньшим tier; при равном tier — более длинный сегмент
                var head = a.tier < b.tier || (a.tier === b.tier && segLen(a) >= segLen(b)) ? a : b;
                var minTier = Math.min(a.tier, b.tier);

                if (!best || minTier < best.minTier || (minTier === best.minTier && head.tier < best.head.tier)) {
                    best = { minTier: minTier, head: head };
                }
            });
        });

        if (best) return best.head;

        // Нет согласия — кандидат с минимальным tier, при равном tier более длинный
        var sorted = group.slice().sort(function (x, y) { return x.tier - y.tier || segLen(y) - segLen(x); });

        return sorted[0] || null;
    }

    function mergeCandidates(lists) {
        var byType = {};

        lists.forEach(function (list) {
            (list || []).forEach(function (cand) {
                if (!cand || !cand.type) return;

                (byType[cand.type] = byType[cand.type] || []).push(cand);
            });
        });

        var out = [];

        TYPES.forEach(function (type) {
            var group = byType[type];

            if (!group || !group.length) return;

            var chosen = pickForType(group);

            if (chosen) out.push(single(chosen));
        });

        return out.filter(function (seg) {
            return seg.end == null || seg.end - seg.start >= LIMITS.min_length;
        });
    }

    function mergeSources(theintrodb, introhater, skipdb, aniskip) {
        return mergeCandidates([
            reduceByType(theintrodb, 'theintrodb'),
            reduceByType(introhater, 'introhater'),
            reduceByType(skipdb, 'skipdb'),
            aniskip || []
        ]);
    }

    function findSegment(list, time) {
        for (var i = 0; i < list.length; i++) {
            var seg = list[i];

            if (time >= seg.start && (seg.end == null || time < seg.end)) return seg;
        }

        return null;
    }

    function buildCacheKey(meta) {
        return CACHE_PREFIX + (meta.tmdb || meta.imdb) + '_s' + meta.season + '_e' + meta.episode;
    }

    function sanitizeSegments(list) {
        if (!Array.isArray(list)) return [];

        return list.filter(function (seg) {
            return seg && typeof seg === 'object' && isNumber(seg.start) && seg.start >= 0 &&
                (seg.end == null || (isNumber(seg.end) && seg.end > seg.start));
        });
    }

    function makeCacheRecord(segments, now, aniskipRaw) {
        now = isNumber(now) ? now : Date.now();

        var list = Array.isArray(segments) ? segments : [];

        return {
            t: now,
            ttl: list.length ? LIMITS.cache_days * 86400000 : LIMITS.cache_miss_hours * 3600000,
            v: list,
            ak: aniskipRaw || null
        };
    }

    function isFresh(record, now) {
        now = isNumber(now) ? now : Date.now();

        return Boolean(record && typeof record === 'object' &&
            isNumber(record.t) && isNumber(record.ttl) && record.ttl > 0 &&
            now - record.t <= record.ttl);
    }

    // Возвращает ключи к удалению, чтобы после добавления одной новой записи
    // в кэше осталось не больше max записей
    function pruneKeys(entries, max) {
        if (!Array.isArray(entries) || !isNumber(max) || max < 1) return [];

        var sorted = entries.filter(function (e) {
            return e && typeof e === 'object' && typeof e.key === 'string' && isNumber(e.t);
        }).sort(function (a, b) { return a.t - b.t; });

        var extra = sorted.length - max + 1;

        if (extra <= 0) return [];

        return sorted.slice(0, extra).map(function (e) { return e.key; });
    }

    function isLegacyCacheKey(key) {
        return typeof key === 'string' && LEGACY_CACHE_RE.test(key);
    }

    function toInt(value) {
        var n = parseInt(value, 10);

        return isNaN(n) ? null : n;
    }

    function firstInt() {
        for (var i = 0; i < arguments.length; i++) {
            var n = toInt(arguments[i]);

            // Отрицательные season/episode не валидны; 0 (спецвыпуски) остаётся
            if (n != null && n >= 0) return n;
        }

        return null;
    }

    function findPlaylistItem(list, data, ctx) {
        if (!Array.isArray(list) || !list.length) return null;

        var i, item;

        // item.url может быть функцией отложенного stream — сравниваем только значения
        if (data && data.url != null) {
            for (i = 0; i < list.length; i++) {
                item = list[i];
                if (item && typeof item === 'object' && item.url === data.url) return item;
            }
        }

        var other = ctx && Array.isArray(ctx.playlist) && ctx.playlist !== list ? ctx.playlist : null;

        if (other && data && data.url != null) {
            for (i = 0; i < other.length; i++) {
                item = other[i];
                if (item && typeof item === 'object' && item.url === data.url) return item;
            }
        }

        var source = other || list;

        for (i = 0; i < source.length; i++) {
            item = source[i];
            if (item && typeof item === 'object' && item.selected === true) return item;
        }

        if (ctx && isNumber(ctx.playlistPosition) && ctx.playlistPosition >= 0 && source[ctx.playlistPosition]) {
            return source[ctx.playlistPosition];
        }

        return null;
    }

    function isNonTmdbCard(card) {
        return /^lampakit_/.test(String(card && card.source || ''));
    }

    function extractMeta(data, ctx) {
        data = data && typeof data === 'object' ? data : {};
        ctx = ctx || {};

        var season = firstInt(data.season, data.season_number);
        var episode = firstInt(data.episode, data.episode_number);

        var tl = data.timeline && typeof data.timeline === 'object' ? data.timeline : null;

        if (season == null && tl) season = firstInt(tl.season, tl.season_number);
        if (episode == null && tl) episode = firstInt(tl.episode, tl.episode_number);

        var list = Array.isArray(data.playlist) ? data.playlist : (Array.isArray(ctx.playlist) ? ctx.playlist : null);
        var item = findPlaylistItem(list, data, ctx);

        if (item) {
            if (season == null) season = firstInt(item.season, item.season_number, item.s);
            if (episode == null) episode = firstInt(item.episode, item.episode_number, item.e);

            var itemTl = item.timeline && typeof item.timeline === 'object' ? item.timeline : null;

            if (itemTl) {
                if (season == null) season = firstInt(itemTl.season, itemTl.season_number);
                if (episode == null) episode = firstInt(itemTl.episode, itemTl.episode_number);
            }
        }

        if ((season == null || episode == null) && data.title) {
            var match = String(data.title).match(/[Ss](\d+)[\s._-]*[Ee](\d+)/);

            if (match) {
                if (season == null) season = toInt(match[1]);
                if (episode == null) episode = toInt(match[2]);
            }
        }

        var tmdb = null;
        var imdb = null;
        var mal = null;
        var cards = [];

        if (data.card) cards.push(data.card);
        if (data.movie) cards.push(data.movie);

        var active = ctx.activity;

        if (active) {
            if (active.card) cards.push(active.card);
            if (active.movie) cards.push(active.movie);
        }

        for (var i = 0; i < cards.length; i++) {
            var card = cards[i];

            if (!card || typeof card !== 'object') continue;

            if (tmdb == null) {
                var mapped = toInt(card.tmdb_id);

                if (mapped > 0) {
                    tmdb = mapped;
                }
                else if (!isNonTmdbCard(card)) {
                    var id = toInt(card.id);

                    if (id > 0) tmdb = id;
                }
            }

            if (!imdb && card.imdb_id) imdb = card.imdb_id;

            // MAL id есть только у Shikimori/аниме-карточек; у обычных TMDB-карточек card.id — не MAL
            if (mal == null) {
                var malId = firstInt(card.mal_id, card.shikimori_id);

                if (malId != null) {
                    mal = malId;
                }
                else if (/^(lampakit_|minimal_shiki)/.test(String(card.source || ''))) {
                    mal = toInt(card.id);
                }
            }
        }

        return { tmdb: tmdb, imdb: imdb, mal: mal, season: season, episode: episode };
    }

    if (typeof module === 'object' && module.exports) {
        module.exports = {
            LIMITS: LIMITS,
            CACHE_PREFIX: CACHE_PREFIX,
            parseTheIntroDb: parseTheIntroDb,
            parseIntroHater: parseIntroHater,
            parseSkipDb: parseSkipDb,
            parseAniSkip: parseAniSkip,
            mergeSources: mergeSources,
            overlapRatio: overlapRatio,
            findSegment: findSegment,
            buildCacheKey: buildCacheKey,
            sanitizeSegments: sanitizeSegments,
            makeCacheRecord: makeCacheRecord,
            isFresh: isFresh,
            pruneKeys: pruneKeys,
            isLegacyCacheKey: isLegacyCacheKey,
            extractMeta: extractMeta
        };

        return;
    }

    // ===== браузерная часть =====

    var state = {
        segments: [],
        active: null,
        skip: null,
        token: 0,
        raw: null
    };

    function log() {
        var args = Array.prototype.slice.call(arguments);

        args.unshift('[autoskip]');

        try {
            var fn = typeof console.log === 'function' ? console.log : console.info;
            fn.apply(console, args);
        }
        catch (e) { /* консоль недоступна */ }
    }

    function notify(text) {
        try {
            if (window.Lampa && window.Lampa.Noty && typeof window.Lampa.Noty.show === 'function') {
                window.Lampa.Noty.show(text);
                return true;
            }
        }
        catch (e) { /* уведомления недоступны */ }

        return false;
    }

    log('loaded v' + VERSION);

    // Storage may return booleans or their string/number forms depending on the Lampa build.
    function isOn(value) {
        if (value === undefined || value === null || value === '') return false;
        return !(value === false || value === 'false' || value === 0 || value === '0' || value === 'no');
    }

    function isEnabled() {
        var value = window.Lampa.Storage.field('autoskip_enabled');
        return value === undefined || value === null || value === '' ? true : isOn(value);
    }

    function isAuto() {
        return isOn(window.Lampa.Storage.field('autoskip_auto'));
    }

    function isTypeEnabled(type) {
        var value = window.Lampa.Storage.field('autoskip_type_' + type);
        return value === undefined || value === null || value === '' ? true : isOn(value);
    }

    // Встроенный пропуск Lampa выключаем, пока плагин включён.
    function applyBuiltin() {
        try {
            var Storage = window.Lampa.Storage;
            var saved = localStorage.getItem(BUILTIN_KEY);

            if (isEnabled()) {
                if (Storage.get('player_segments_skip', 'auto') !== 'none') {
                    if (saved === null) localStorage.setItem(BUILTIN_KEY, Storage.get('player_segments_skip', 'auto'));
                    Storage.set('player_segments_skip', 'none');
                }
            }
            else if (saved !== null) {
                Storage.set('player_segments_skip', saved);
                localStorage.removeItem(BUILTIN_KEY);
            }
        }
        catch (e) { /* хранилище недоступно — плагин всё равно работает */ }
    }

    // ===== запросы и кеш =====

    function fetchJson(url, timeout) {
        return new Promise(function (resolve) {
            var done = false;

            function finish(value) {
                if (!done) {
                    done = true;
                    resolve(value);
                }
            }

            try {
                var xhr = new XMLHttpRequest();

                xhr.open('GET', url, true);
                xhr.timeout = timeout;
                xhr.setRequestHeader('Accept', 'application/json');
                xhr.onload = function () {
                    // 204/404 — валидный ответ «данных нет»
                    if (xhr.status === 204 || xhr.status === 404) return finish({ ok: true, empty: true, body: null });
                    if (xhr.status < 200 || xhr.status >= 300) return finish({ ok: false, retry: true, status: xhr.status });

                    try {
                        finish({ ok: true, body: JSON.parse(xhr.responseText) });
                    }
                    catch (e) {
                        // Битый JSON: не ретраим (ответ не изменится) и не кэшируем как «пусто»,
                        // чтобы не блокировать пропуск на 6 часов
                        finish({ ok: false, retry: false, error: 'json' });
                    }
                };
                xhr.onerror = function () { finish({ ok: false, retry: true, error: 'network' }); };
                xhr.ontimeout = function () { finish({ ok: false, retry: true, error: 'timeout' }); };
                xhr.send();
            }
            catch (e) {
                finish({ ok: false, retry: true, error: 'xhr' });
            }
        });
    }

    // Повторяем только сетевые сбои (retry:true); 204/404 — валидное «пусто».
    // tries=0 всё равно даёт одну попытку (attempt=1 >= 0)
    function fetchWithRetry(url, timeout, tries, delay) {
        tries = tries || LIMITS.retry_tries;
        delay = delay == null ? LIMITS.retry_delay : delay;

        var attempt = 0;

        function run() {
            attempt++;

            return fetchJson(url, timeout).then(function (res) {
                if (res.ok || res.retry === false || attempt >= tries) return res;

                log('retry', attempt, url, res.status || res.error || 'error');

                return new Promise(function (resolve) {
                    setTimeout(function () { resolve(run()); }, delay * attempt);
                });
            });
        }

        return run();
    }

    function cacheGet(key) {
        try {
            var raw = localStorage.getItem(key);

            if (!raw) return null;

            var item = JSON.parse(raw);

            if (!isFresh(item, Date.now()) || !Array.isArray(item.v)) {
                localStorage.removeItem(key);
                return null;
            }

            return { segments: sanitizeSegments(item.v), aniskipRaw: item.ak || null };
        }
        catch (e) {
            return null;
        }
    }

    function storageKeys(filter) {
        var keys = [];

        try {
            for (var i = 0; i < localStorage.length; i++) {
                var k = localStorage.key(i);

                if (k && filter(k)) keys.push(k);
            }
        }
        catch (e) { /* хранилище недоступно */ }

        return keys;
    }

    function cacheTime(key) {
        try {
            var item = JSON.parse(localStorage.getItem(key));

            return item && isNumber(item.t) ? item.t : 0;
        }
        catch (e) {
            return 0;
        }
    }

    function cacheSet(key, segments, aniskipRaw) {
        try {
            // Сначала вытесняем самые старые: при заполненной квоте setItem
            // выбросит QuotaExceededError до того, как вытеснение успеет сработать
            var candidates = storageKeys(function (k) {
                return k !== key && k.indexOf(CACHE_PREFIX) === 0;
            }).map(function (k) { return { key: k, t: cacheTime(k) }; });

            pruneKeys(candidates, LIMITS.cache_max).forEach(function (k) {
                localStorage.removeItem(k);
            });

            localStorage.setItem(key, JSON.stringify(makeCacheRecord(segments, Date.now(), aniskipRaw)));
        }
        catch (e) { log('cache write failed', e && e.message); }
    }

    function migrateLegacyCache() {
        var removed = 0;

        try {
            var keys = storageKeys(function (k) {
                return isLegacyCacheKey(k) || k.indexOf(PREV_CACHE_PREFIX) === 0;
            });

            keys.forEach(function (k) { localStorage.removeItem(k); removed++; });

            if (localStorage.getItem(LEGACY_INDEX) !== null) {
                localStorage.removeItem(LEGACY_INDEX);
                removed++;
            }
        }
        catch (e) { /* миграция не критична */ }

        if (removed) log('removed legacy cache entries:', removed);
    }

    function clearCache() {
        var removed = 0;

        try {
            var keys = storageKeys(function (k) {
                return k.indexOf(CACHE_PREFIX) === 0 || k.indexOf(PREV_CACHE_PREFIX) === 0 ||
                    isLegacyCacheKey(k) || k === LEGACY_INDEX;
            });

            keys.forEach(function (k) { localStorage.removeItem(k); removed++; });
        }
        catch (e) { /* хранилище недоступно */ }

        log('cache cleared, keys removed:', removed);

        return removed;
    }

    function debugCache(now) {
        now = isNumber(now) ? now : Date.now();

        var rows = storageKeys(function (k) {
            return k.indexOf(CACHE_PREFIX) === 0 || isLegacyCacheKey(k) || k === LEGACY_INDEX;
        }).map(function (k) {
            var row = { key: k };

            try {
                var item = JSON.parse(localStorage.getItem(k));

                if (Array.isArray(item)) {
                    row.format = 'legacy';
                    row.count = item.length;
                }
                else if (item && typeof item === 'object') {
                    row.ageMin = isNumber(item.t) ? Math.round((now - item.t) / 60000) : null;
                    row.ttlMin = isNumber(item.ttl) ? Math.round(item.ttl / 60000) : null;
                    row.count = Array.isArray(item.v) ? item.v.length : 0;
                    row.fresh = isFresh(item, now);
                }
                else {
                    row.broken = true;
                }
            }
            catch (e) {
                row.broken = true;
            }

            return row;
        });

        if (typeof console !== 'undefined') {
            if (typeof console.table === 'function') console.table(rows);
            else log('cache:', rows);
        }

        return rows;
    }

    function sourceStatus(res) {
        if (!res) return 'none';
        if (res.ok) return res.empty ? 'empty' : 'ok';
        return 'err:' + (res.status || res.error || 'unknown');
    }

    function load(meta) {
        var key = buildCacheKey(meta);
        var cached = cacheGet(key);

        if (cached) {
            log('cache hit', key, cached.segments.length);

            return Promise.resolve({
                segments: cached.segments,
                lists: [cached.segments.map(function (seg) {
                    return { type: seg.type, start: seg.start, end: seg.end, source: seg.source, tier: seg.tier, seg: seg };
                })],
                aniskipRaw: cached.aniskipRaw
            });
        }

        log('cache miss', key);

        var id = meta.tmdb ? 'tmdb_id=' + meta.tmdb : 'imdb_id=' + meta.imdb;
        var requests = [
            // TheIntroDB
            fetchWithRetry(
                'https://api.theintrodb.org/v4/media?' + id + '&season=' + meta.season + '&episode=' + meta.episode + '&details=true',
                LIMITS.request_timeout
            ),
            // IntroHater
            meta.imdb
                ? fetchWithRetry(
                    'https://introhater.com/api/segments/' + encodeURIComponent(meta.imdb) + ':' + meta.season + ':' + meta.episode,
                    LIMITS.request_timeout
                )
                : Promise.resolve({ ok: true, empty: true, body: null }),
            // SkipDB
            meta.imdb
                ? fetchWithRetry(
                    'https://skipdb.tv/api/segments?imdb_id=' + encodeURIComponent(meta.imdb) + '&season=' + meta.season + '&episode=' + meta.episode,
                    LIMITS.request_timeout
                )
                : Promise.resolve({ ok: true, empty: true, body: null }),
            // AniSkip (episodeLength=0 — все варианты релизов; вариант выбирается по длительности вторым проходом)
            meta.mal
                ? fetchJson(
                    'https://api.aniskip.com/v2/skip-times/' + meta.mal + '/' + meta.episode +
                    '?types[]=op&types[]=ed&types[]=recap&types[]=mixed-op&types[]=mixed-ed&episodeLength=0',
                    LIMITS.request_timeout
                )
                : Promise.resolve({ ok: true, empty: true, body: null })
        ];

        return Promise.all(requests).then(function (res) {
            var raw = {
                theintrodb: parseTheIntroDb(res[0].body),
                introhater: parseIntroHater(res[1].body),
                skipdb: parseSkipDb(res[2].body),
                aniskipRaw: res[3].body
            };

            var segments = mergeSources(raw.theintrodb, raw.introhater, raw.skipdb, []);

            log('fetch', key, 'sources:', sourceStatus(res[0]), sourceStatus(res[1]), sourceStatus(res[2]), sourceStatus(res[3]), 'segments:', segments.length);

            // Сбой источника не кэшируем: иначе серия останется без пропуска на неделю
            if (res[0].ok && res[1].ok && res[2].ok && res[3].ok) {
                cacheSet(key, segments, raw.aniskipRaw);
                log('cache write', key, 'segments:', segments.length,
                    'ttlMin:', segments.length ? LIMITS.cache_days * 1440 : LIMITS.cache_miss_hours * 60);
            }
            else {
                log('not cached: source failed', key);
            }

            var lists = [
                reduceByType(raw.theintrodb, 'theintrodb'),
                reduceByType(raw.introhater, 'introhater'),
                reduceByType(raw.skipdb, 'skipdb')
            ];

            return { segments: segments, lists: lists, aniskipRaw: raw.aniskipRaw };
        });
    }

    // Второй проход AniSkip: вариант выбирается по известной длительности видео
    function applyAniskip(duration) {
        var raw = state.raw;

        if (!raw || raw.applied || !raw.aniskipRaw) return;

        var candidates = parseAniSkip(raw.aniskipRaw, duration);

        raw.applied = true;

        if (!candidates.length) return;

        state.segments = mergeCandidates(raw.lists.concat([candidates]));

        log('aniskip applied', 'duration:', Math.round(duration), 'segments:', state.segments.length);

        if (state.segments.length) drawBands();
    }

    // ===== метаданные эпизода =====

    function playerMeta(data) {
        var ctx = { activity: null, playlist: null, playlistPosition: -1 };

        try { ctx.activity = window.Lampa.Activity.active(); }
        catch (e) { /* вне экрана активности */ }

        try {
            var playlist = window.Lampa.PlayerPlaylist;

            if (playlist && typeof playlist.get === 'function') {
                ctx.playlist = playlist.get();

                if (typeof playlist.position === 'function') ctx.playlistPosition = playlist.position();
            }
        }
        catch (e) { /* старый клиент без PlayerPlaylist */ }

        return extractMeta(data, ctx);
    }

    // ===== кнопки =====

    var ui = {
        el: null,
        mode: '',
        timer: null,
        onPress: null
    };

    function controllerName() {
        try { return window.Lampa.Controller.enabled().name || ''; }
        catch (e) { return ''; }
    }

    function panelVisible() {
        try {
            return typeof window.Lampa.PlayerPanel.visibleStatus === 'function' &&
                window.Lampa.PlayerPanel.visibleStatus();
        }
        catch (e) { return false; }
    }

    function injectCss() {
        if (document.getElementById('autoskip-css')) return;

        var style = document.createElement('style');

        style.id = 'autoskip-css';
        style.textContent = [
            '.autoskip-btn{position:absolute;right:1.5em;bottom:1.5em;z-index:20;display:flex;align-items:center;padding:.85em 1.35em;border-radius:2em;',
            'background:rgba(28,28,28,.72);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);color:#fff;font-size:1.4em;line-height:1.2;',
            'box-shadow:0 4px 18px rgba(0,0,0,.35);transition:bottom .3s,opacity .2s,transform .2s,background .2s,box-shadow .2s;cursor:pointer}',
            '.autoskip-btn.focus,.autoskip-btn:hover{background:rgba(48,48,48,.9);box-shadow:0 0 0 .03em rgba(255,255,255,.3),0 4px 18px rgba(0,0,0,.4)}',
            '.autoskip-btn.autoskip-hide{display:none}',
            '.autoskip-btn__hint{position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:2em;height:2em;margin-left:.75em}',
            '.autoskip-btn__ring{position:absolute;left:0;top:0;width:100%;height:100%;transform:rotate(-90deg);overflow:visible;pointer-events:none}',
            '.autoskip-btn__ring circle{fill:none;stroke-width:3;stroke-linecap:round}',
            '.autoskip-btn__ring-bg{stroke:rgba(255,255,255,.25)}',
            '.autoskip-btn__ring-line{stroke:#fff;stroke-dasharray:97.39;transition:stroke-dashoffset .25s linear}',
            '.autoskip-btn__hint-text{font-size:.62em;font-weight:700;letter-spacing:.02em}',
            '.autoskip-band{position:absolute;top:0;height:100%;border-radius:5em;background:rgba(150,90,255,.55)}',
            '.player--panel-visible .autoskip-btn{bottom:12em}'
        ].join('');

        document.head.appendChild(style);
    }

    function ensureButton() {
        if (ui.el && ui.el.parentNode) return ui.el;

        injectCss();

        var el = document.createElement('div');

        el.className = 'autoskip-btn selector autoskip-hide';
        el.innerHTML = '<span class="autoskip-btn__text"></span>' +
            '<span class="autoskip-btn__hint">' +
                '<svg class="autoskip-btn__ring" viewBox="0 0 36 36">' +
                    '<circle class="autoskip-btn__ring-bg" cx="18" cy="18" r="15.5"></circle>' +
                    '<circle class="autoskip-btn__ring-line" cx="18" cy="18" r="15.5"></circle>' +
                '</svg>' +
                '<span class="autoskip-btn__hint-text"></span>' +
            '</span>';

        // OK с пульта и клик мышью Lampa сама приводит к hover:enter
        el.addEventListener('hover:enter', function () { ui.press(); });

        ui.el = el;
        ui.text = el.querySelector('.autoskip-btn__text');
        ui.hint = el.querySelector('.autoskip-btn__hint-text');
        ui.ring = el.querySelector('.autoskip-btn__ring-line');

        return el;
    }

    var RING_LENGTH = 2 * Math.PI * 15.5; // длина окружности кольца, viewBox 36×36

    // ratio: 1 — полное кольцо, 0 — пустое
    function setRing(ratio) {
        if (!ui.ring) return;

        ratio = Math.max(0, Math.min(1, ratio));
        ui.ring.style.strokeDashoffset = (RING_LENGTH * (1 - ratio)).toFixed(2);
    }

    function mountButton() {
        var el = ensureButton();
        var player = document.querySelector('.player');

        if (player && el.parentNode !== player) player.appendChild(el);
        else if (!player && !el.parentNode) document.body.appendChild(el);
    }

    function clearTimer() {
        if (ui.timer) {
            clearInterval(ui.timer);
            ui.timer = null;
        }
    }

    // opts: { label, mode, onPress, seconds, onTimeout }
    function showButton(opts) {
        mountButton();

        clearTimer();

        ui.mode = opts.mode;
        ui.onPress = opts.onPress;
        ui.text.textContent = opts.label;
        ui.hint.textContent = opts.seconds ? opts.seconds : 'OK';
        ui.el.classList.remove('autoskip-hide');
        setRing(1);

        if (controllerName() === 'player' && !panelVisible()) window.Lampa.Controller.toggle('autoskip');

        if (!opts.seconds) return;

        var left = opts.seconds;

        ui.timer = setInterval(function () {
            left--;

            if (left <= 0) {
                clearTimer();
                hideButton();
                if (opts.onTimeout) opts.onTimeout();
                return;
            }

            ui.hint.textContent = left;
            setRing(left / opts.seconds);
        }, 1000);
    }

    function hideButton() {
        clearTimer();

        ui.mode = '';
        ui.onPress = null;

        if (ui.el) ui.el.classList.add('autoskip-hide');

        if (controllerName() === 'autoskip') window.Lampa.Controller.toggle('player');
    }

    ui.press = function () {
        var handler = ui.onPress;

        if (handler) handler();
    };

    // Контроллер повторяет штатный player_skip: другие клавиши работают как в плеере
    function addController() {
        var Controller = window.Lampa.Controller;
        var Panel = window.Lampa.PlayerPanel;
        var Player = window.Lampa.Player;

        Controller.add('autoskip', {
            toggle: function () {
                if (typeof Player.render !== 'function') return;

                var html = Player.render();

                Controller.collectionSet(html);
                Controller.collectionFocus(ui.el, html);
            },
            up: function () {
                if (typeof Panel.visibleStatus !== 'function') return;

                if (Panel.visibleStatus()) Panel.hide();
                else Panel.reveal();
            },
            down: function () {
                if (typeof Panel.toggle === 'function') Panel.toggle();
            },
            left: function () {
                if (typeof Player.toggle === 'function') Player.toggle();
            },
            right: function () {
                if (typeof Player.toggle === 'function') Player.toggle();
            },
            gone: function () {
                if (ui.el) ui.el.classList.remove('focus');
            },
            back: function () {
                if (typeof Player.close === 'function') Player.close();
            }
        });
    }

    // ===== пропуск и возврат =====

    function video() {
        try { return window.Lampa.PlayerVideo.video(); } catch (e) { return null; }
    }

    function seek(seconds) {
        if (!isNumber(seconds)) return;

        try { window.Lampa.PlayerVideo.to(seconds); }
        catch (e) { /* плеер мог закрыться */ }
    }

    function skip(seg) {
        var v = video();

        if (!v) return;

        var from = Number(v.currentTime);
        var duration = Number(v.duration);
        var to = seg.end == null ? duration : Number(seg.end);

        if (!isNumber(from) || !isNumber(to)) return;

        if (isNumber(duration) && duration > 0) to = Math.min(to, duration);

        if (!(to > from)) return;

        seg.done = true;
        state.active = null;

        seek(to);

        // state.skip живёт до следующего пропуска: если окно «Вернуть» истекло,
        // сегмент остаётся done — окно возврата закрыто, повторно не предлагаем
        state.skip = { from: from, seg: seg };

        showButton({
            label: 'Вернуть',
            mode: 'return',
            seconds: LIMITS.return_countdown,
            onPress: function () {
                var pending = state.skip;

                state.skip = null;
                hideButton();

                if (!pending) return;

                // Возвращаем сегмент в работу: кнопка появится снова, но уже ручная
                pending.seg.done = false;
                pending.seg.manual = true;

                seek(pending.from);
            }
        });
    }

    function offer(seg) {
        if (isAuto() && !seg.manual) {
            showButton({
                label: 'Пропуск через',
                mode: 'skip',
                seconds: LIMITS.auto_countdown,
                onPress: function () { skip(seg); },
                onTimeout: function () { skip(seg); }
            });
        }
        else {
            showButton({
                label: LABELS[seg.type] || 'Пропустить',
                mode: 'skip',
                onPress: function () { skip(seg); }
            });
        }
    }

    // ===== полосы на таймлайне =====

    function drawBands() {
        var v = video();
        var layer = document.querySelector('.player-panel__timeline-segments');

        if (!v || !layer || !v.duration || !state.segments.length) return;

        var duration = v.duration;

        Array.prototype.slice.call(layer.querySelectorAll('.autoskip-band')).forEach(function (el) {
            el.parentNode.removeChild(el);
        });

        state.segments.forEach(function (seg) {
            if (seg.done || !isTypeEnabled(seg.type)) return;

            var start = Math.max(0, seg.start || 0);
            var end = seg.end == null ? duration : Math.min(duration, seg.end);

            if (end <= start) return;

            var el = document.createElement('div');

            el.className = 'autoskip-band';
            el.style.left = (start / duration * 100) + '%';
            el.style.width = ((end - start) / duration * 100) + '%';

            layer.appendChild(el);
        });
    }

    function bandsMissing() {
        var layer = document.querySelector('.player-panel__timeline-segments');

        if (!layer || layer.querySelector('.autoskip-band')) return false;

        return state.segments.some(function (seg) {
            return !seg.done && isTypeEnabled(seg.type);
        });
    }

    // ===== события плеера =====

    function onStart(data) {
        state.segments = [];
        state.active = null;
        state.skip = null;
        state.raw = null;
        state.token++;

        var token = state.token;

        hideButton();
        applyBuiltin();

        if (!isEnabled()) return;

        var meta = playerMeta(data);

        if (!meta.tmdb && !meta.imdb) {
            log('skip: no tmdb/imdb id', meta);
            return;
        }

        if (meta.season == null || meta.episode == null) {
            log('skip: no season/episode', meta);
            return;
        }

        load(meta).then(function (result) {
            if (token !== state.token) return;

            state.segments = result.segments;
            state.raw = { token: token, lists: result.lists, aniskipRaw: result.aniskipRaw, applied: false };

            if (state.segments.length) drawBands();
        });
    }

    function onTime(current) {
        if (!isEnabled()) {
            if (ui.mode) hideButton();

            return;
        }

        // Второй проход AniSkip: когда известна длительность видео, выбираем вариант релиза
        if (state.raw && !state.raw.applied && state.raw.aniskipRaw && state.raw.token === state.token) {
            var rawVideo = video();

            if (rawVideo && isNumber(rawVideo.duration) && rawVideo.duration > 0) {
                applyAniskip(rawVideo.duration);

                if (!state.segments.length) return;
            }
        }

        if (!state.segments.length) return;

        if (bandsMissing()) drawBands();

        var seg = findSegment(state.segments, current);

        if (!seg) {
            state.active = null;

            if (ui.mode === 'skip') hideButton();

            return;
        }

        if (seg.done || !isTypeEnabled(seg.type)) {
            if (ui.mode === 'skip') hideButton();

            return;
        }

        // Пока кнопка на экране, фокус должен вернуться на неё после закрытия панели;
        // открытую панель не трогаем, иначе фокус будет прыгать на кнопку каждый timeupdate
        if (ui.mode && controllerName() === 'player' && !panelVisible()) window.Lampa.Controller.toggle('autoskip');

        // Кольцо вокруг OK убывает по мере приближения к концу сегмента
        if (ui.mode === 'skip' && !ui.timer) {
            var v = video();
            var end = seg.end == null ? (v && v.duration) || 0 : seg.end;
            var length = end - seg.start;

            if (length > 0) setRing((end - current) / length);
        }

        if (ui.mode === 'return') return;
        if (state.active === seg) return;

        state.active = seg;

        offer(seg);
    }

    function onDestroy() {
        state.segments = [];
        state.active = null;
        state.skip = null;
        state.raw = null;
        state.token++;

        hideButton();
    }

    // ===== настройки =====

    function addParam(name, field, description, value) {
        window.Lampa.SettingsApi.addParam({
            component: 'autoskip',
            param: { name: name, type: 'trigger', default: value },
            field: { name: field, description: description },
            onChange: function () {
                applyBuiltin();

                if (!isEnabled()) hideButton();
            }
        });
    }

    function initSettings() {
        window.Lampa.SettingsApi.addComponent({
            component: 'autoskip',
            name: 'Пропуск заставок',
            icon: '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 4 15 12 5 20 5 4"></polygon><line x1="19" y1="5" x2="19" y2="19"></line></svg>'
        });

        addParam('autoskip_enabled', 'Включить плагин', 'Показывать пропуск заставок. Встроенный пропуск Lampa при этом выключается', true);
        addParam('autoskip_auto', 'Автопропуск', 'Перематывать сам через 4 секунды, с кнопкой «Вернуть»', false);
        addParam('autoskip_type_intro', 'Заставка', 'Пропускать сегменты intro', true);
        addParam('autoskip_type_recap', 'Рекап', 'Пропускать сегменты recap', true);
        addParam('autoskip_type_credits', 'Титры', 'Пропускать сегменты credits', true);
        addParam('autoskip_type_preview', 'Превью', 'Пропускать сегменты preview', false);

        window.Lampa.SettingsApi.addParam({
            component: 'autoskip',
            param: { name: 'autoskip_clear_cache', type: 'button' },
            field: { name: 'Сбросить кэш пропусков', description: 'Удалить сохранённые сегменты и запросить их заново' },
            onChange: function () {
                clearCache();
                notify('Кэш пропусков сброшен');
            }
        });
    }

    // ===== запуск =====

    var inited = false;

    function boot() {
        if (inited) return;

        var Lampa = window.Lampa;

        if (!Lampa || !Lampa.SettingsApi || !Lampa.Player || !Lampa.PlayerVideo || !Lampa.Storage ||
            !Lampa.Controller || !Lampa.PlayerPanel) {
            setTimeout(boot, 500);
            return;
        }

        inited = true;

        migrateLegacyCache();
        initSettings();
        addController();
        applyBuiltin();

        window.autoskip = {
            version: VERSION,
            cacheVersion: CACHE_VERSION,
            clearCache: clearCache,
            debugCache: debugCache,
            segments: function () { return state.segments; },
            LIMITS: LIMITS
        };

        Lampa.Player.listener.follow('start', onStart);
        Lampa.Player.listener.follow('destroy', onDestroy);
        Lampa.PlayerVideo.listener.follow('timeupdate', function (e) { onTime(e.current); });
        Lampa.PlayerVideo.listener.follow('loadeddata', drawBands);

        log('ready v' + VERSION);
    }

    if (window.Lampa && window.Lampa.Listener) {
        window.Lampa.Listener.follow('app', function (e) {
            if (e.type === 'ready') boot();
        });
    }

    setTimeout(boot, 1000);
})();

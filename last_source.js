/*
 * last_source — «Продолжить» в истории Lampa сразу открывает последний источник.
 *
 * Если тайтл смотрели через Lampac Online — открывается экран онлайн-компонента
 * на последнем балансере (online_last_balanser). Если последним был торрент —
 * открывается список торрентов для этой карточки.
 */
(function () {
    'use strict';

    if (window.__last_source_loaded) return;
    window.__last_source_loaded = true;

    var VERSION = '1.0.1';
    var ONLINE_COMPONENT = 'lampac';
    var SETTINGS_COMPONENT = 'last_source';

    // ===== pure: routing (checked by last_source.test.cjs) =====

    function normalizeCard(card) {
        var out = {};
        var keys = Object.keys(card || {});

        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            if (key !== 'watch_history') out[key] = card[key];
        }

        if (!out.title && out.name) out.title = out.name;
        if (!out.original_title && out.original_name) out.original_title = out.original_name;
        if (!out.name && out.original_name) out.name = out.title || out.original_name;
        if (!out.genres) out.genres = [];

        return out;
    }

    function titleKey(movie) {
        var value = movie.number_of_seasons ? movie.original_name : movie.original_title;
        if (!value) value = movie.original_name || movie.original_title || movie.title || movie.name || '';
        return value + '';
    }

    function routeKind(watchedRow, onlineBalancer) {
        if (watchedRow && typeof watchedRow === 'object') {
            if (watchedRow.balanser_name === 'Torrent') return 'torrent';
            if (watchedRow.balanser || watchedRow.balanser_name) return 'online';
        }

        if (onlineBalancer) return 'online';
        return null;
    }

    function searchCombinations(movie) {
        var year = ((movie.first_air_date || movie.release_date || '0000') + '').slice(0, 4);
        var original = movie.original_title || '';
        var title = movie.title || '';

        return {
            df: original,
            df_year: original + ' ' + year,
            df_lg: original + ' ' + title,
            df_lg_year: original + ' ' + title + ' ' + year,
            lg: title,
            lg_year: title + ' ' + year,
            lg_df: title + ' ' + original,
            lg_df_year: title + ' ' + original + ' ' + year
        };
    }

    function onlineParams(movie, fixSearch, translate) {
        return {
            url: '',
            title: translate('title_online'),
            component: ONLINE_COMPONENT,
            search: fixSearch ? fixSearch : movie.title,
            search_one: movie.title,
            search_two: movie.original_title,
            movie: movie,
            page: 1,
            clarification: !!fixSearch
        };
    }

    function torrentsParams(movie, parseLang, translate) {
        var combinations = searchCombinations(movie);

        return {
            url: '',
            title: translate('title_torrents'),
            component: 'torrents',
            search: combinations[parseLang] || movie.original_title || movie.title,
            search_one: movie.title,
            search_two: movie.original_title,
            movie: movie,
            page: 1
        };
    }

    function planRoute(card, data, options) {
        if (!card || typeof card !== 'object') return null;

        var movie = normalizeCard(card);
        if (!movie.img && typeof options.image === 'function') movie.img = options.image(movie);

        var key = options.hash(titleKey(movie));
        var watchedRow = data && data.watched ? data.watched[key] : null;
        var lastBalancer = data && data.lastBalanser ? data.lastBalanser[movie.id] : null;
        var kind = routeKind(watchedRow, lastBalancer);

        if (!kind) return null;

        if (kind === 'torrent') {
            if (!options.torrentsAvailable) return null;
            return {
                kind: 'torrent',
                params: torrentsParams(movie, data.parseLang, options.translate)
            };
        }

        if (!options.onlineAvailable) return null;

        var fixSearch = data && data.clarification ? data.clarification[key] : null;
        return {
            kind: 'online',
            params: onlineParams(movie, fixSearch, options.translate)
        };
    }

    function isHistoryContinuePush(object) {
        return !!object &&
            object.component === 'full' &&
            !!object.card &&
            typeof object.card === 'object' &&
            !!object.card.watch_history &&
            typeof object.card.watch_history === 'object' &&
            object.id == object.card.id;
    }

    // ===== end pure =====

    function readObject(storage, name) {
        if (!storage || typeof storage.get !== 'function') return {};

        var value = storage.get(name, '{}');

        if (typeof value === 'string') {
            if (!value || value === 'undefined' || value === 'null') return {};
            try {
                value = JSON.parse(value);
            } catch (e) {
                return {};
            }
        }

        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }

    function imageUrl(movie, Lampa) {
        if (movie.img) return movie.img;

        if (movie.poster_path && Lampa.Api && typeof Lampa.Api.img === 'function') {
            try {
                return Lampa.Api.img(movie.poster_path, Lampa.Storage.field('poster_size') || 'w300')
                    .replace(/\/w\d{1,4}/, '/w500');
            } catch (e) {}
        }

        return movie.poster || './img/img_broken.svg';
    }

    function onlineAvailable(Lampa) {
        return !!(
            Lampa.Component &&
            typeof Lampa.Component.get === 'function' &&
            Lampa.Component.get(ONLINE_COMPONENT)
        );
    }

    function torrentsAvailable(Lampa, win) {
        var settings = win && win.lampa_settings;

        return !!(
            settings &&
            settings.torrents_use &&
            Lampa.Storage &&
            typeof Lampa.Storage.field === 'function' &&
            Lampa.Storage.field('parser_use')
        );
    }

    function buildRoute(card, Lampa, win) {
        var storage = Lampa.Storage;

        return planRoute(card, {
            watched: readObject(storage, 'online_watched_last'),
            lastBalanser: readObject(storage, 'online_last_balanser'),
            clarification: readObject(storage, 'clarification_search'),
            parseLang: typeof storage.field === 'function' ? storage.field('parse_lang') : ''
        }, {
            hash: Lampa.Utils.hash,
            translate: function (key) { return Lampa.Lang.translate(key); },
            image: function (movie) { return imageUrl(movie, Lampa); },
            onlineAvailable: onlineAvailable(Lampa),
            torrentsAvailable: torrentsAvailable(Lampa, win)
        });
    }

    function settingEnabled(Lampa, name) {
        try {
            return !Lampa.Storage ||
                typeof Lampa.Storage.field !== 'function' ||
                Lampa.Storage.field(name) !== false;
        } catch (e) {
            return true;
        }
    }

    function registerSettings(Lampa) {
        var api = Lampa && Lampa.SettingsApi;

        if (!api ||
            typeof api.addComponent !== 'function' ||
            typeof api.addParam !== 'function') return false;
        if (Lampa.__lastSourceSettings) return true;

        Lampa.__lastSourceSettings = true;

        api.addComponent({
            component: SETTINGS_COMPONENT,
            name: 'Источник из истории',
            icon: '<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="m10 9 5 3-5 3z"/></svg>'
        });

        api.addParam({
            component: SETTINGS_COMPONENT,
            param: { name: 'last_source_enabled', type: 'trigger', default: true },
            field: {
                name: 'Плагин включён',
                description: 'Выключает плагин целиком: «Продолжить» снова открывает карточку.'
            }
        });

        api.addParam({
            component: SETTINGS_COMPONENT,
            param: { name: 'last_source_direct', type: 'trigger', default: true },
            field: {
                name: 'Сразу открывать источник',
                description: 'Открывать онлайн-источник или торренты вместо карточки.'
            }
        });

        return true;
    }

    function install(Lampa, win) {
        var activity = Lampa && Lampa.Activity;

        if (!activity || typeof activity.push !== 'function') return false;
        if (activity.__lastSourcePatched) return true;

        var originalPush = activity.push;

        activity.push = function (object) {
            if (isHistoryContinuePush(object) &&
                settingEnabled(Lampa, 'last_source_enabled') &&
                settingEnabled(Lampa, 'last_source_direct')) {
                var route = null;
                var log = win && win.console;

                try {
                    route = buildRoute(object.card, Lampa, win);
                } catch (e) {
                    if (log && typeof log.warn === 'function') log.warn('[last_source]', e);
                }

                if (route && route.params) {
                    originalPush.call(this, object);

                    try {
                        return originalPush.call(this, route.params);
                    } catch (e) {
                        if (log && typeof log.warn === 'function') log.warn('[last_source]', e);
                        return;
                    }
                }
            }

            return originalPush.apply(this, arguments);
        };

        activity.__lastSourcePatched = true;
        return true;
    }

    function start() {
        var Lampa = window.Lampa;

        if (
            !Lampa ||
            !Lampa.Activity ||
            typeof Lampa.Activity.push !== 'function' ||
            !Lampa.Storage ||
            !Lampa.Utils ||
            !Lampa.Lang
        ) {
            setTimeout(start, 500);
            return;
        }

        if (window.__last_source_started) return;
        window.__last_source_started = true;

        install(Lampa, window);
        registerSettings(Lampa);
        console.log('[last_source] ready v' + VERSION);
    }

    var readyTries = 0;

    function ready() {
        if (typeof window.Lampa === 'undefined') {
            // ~60 s max: do not keep polling forever when the script is loaded outside Lampa.
            if (++readyTries <= 240) setTimeout(ready, 250);
            return;
        }

        if (window.appready) {
            start();
            return;
        }

        if (window.Lampa.Listener && typeof window.Lampa.Listener.follow === 'function') {
            window.Lampa.Listener.follow('app', function (event) {
                if (event.type === 'ready') start();
            });
        }

        setTimeout(start, 1500);
    }

    ready();
})();

// ==UserScript==
// @name         sc-gate-dl
// @namespace    https://github.com/D3SOX/sc-gate-dl
// @version      1.17.0
// @description  Add sc-gate-dl download controls and remember your position in the SoundCloud feed
// @author       D3SOX
// @match        https://soundcloud.com/*
// @match        https://www.soundcloud.com/*
// @icon         https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/webui/public/icon-192.png
// @grant        GM_registerMenuCommand
// @grant        GM_unregisterMenuCommand
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @connect      *
// @connect      localhost
// @connect      127.0.0.1
// @run-at       document-idle
// @homepageURL  https://github.com/D3SOX/sc-gate-dl
// @supportURL   https://github.com/D3SOX/sc-gate-dl/issues
// @downloadURL  https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/userscript/sc-gate-dl.user.js
// @updateURL    https://raw.githubusercontent.com/D3SOX/sc-gate-dl/release/userscript/sc-gate-dl.user.js
// ==/UserScript==

(() => {
	'use strict';

	const IS_TOP_LEVEL = window.self === window.top;

	function shouldRunInDocument(isTopLevel, pathname) {
		if (isTopLevel) return true;
		const parts = pathname.split('/').filter(Boolean);
		if (parts.length !== 3 && parts.length !== 4) return false;
		if (parts[0]?.toLowerCase() !== 'n') return false;
		if (parts[2]?.toLowerCase() === 'sets') return false;
		return parts.length === 3 || /^s-[^/]+$/i.test(parts[3]);
	}

	if (!shouldRunInDocument(IS_TOP_LEVEL, document.location.pathname)) return;

	const WEBUI_BASE_KEY = 'sc-gate-dl-webui-base';
	const PANEL_GEOM_KEY = 'sc-gate-dl-panel-geom';
	const QUEUE_GEOM_KEY = 'sc-gate-dl-queue-geom';
	const AUTO_CLOSE_KEY = 'sc-gate-dl-auto-close';
	const ALWAYS_OPEN_TAB_KEY = 'sc-gate-dl-always-open-tab';
	const FEED_CHECKPOINT_KEY = 'sc-gate-dl-feed-checkpoint';
	const DEFAULT_WEBUI_BASE = 'http://localhost:4321';
	const BUTTON_ATTR = 'data-sc-gate-dl-btn';
	const WRAP_ATTR = 'data-sc-gate-dl-wrap';
	const PANEL_ID = 'sc-gate-dl-panel';
	const QUEUE_ID = 'sc-gate-dl-queue';
	const DIALOG_ID = 'sc-gate-dl-dialog';
	const FEED_NAV_ID = 'sc-gate-dl-feed-nav';
	const BUTTON_LABEL = 'Download with sc-gate-dl';
	const MIN_PANEL_W = 280;
	const MIN_PANEL_H = 240;
	const FEED_CARD_SELECTOR = '.sound, .soundList__item, .userStreamItem';
	const FEED_LOAD_TIMEOUT_MS = 15_000;
	const FEED_SKIP_NOTICE = 'Not saved:';

	/** @type {{ url: string, label: string }[]} */
	const downloadQueue = [];
	const feedTrackUrlCache = new WeakMap();

	const RESERVED_FIRST = new Set([
		'you',
		'discover',
		'stream',
		'library',
		'messages',
		'notifications',
		'settings',
		'pages',
		'charts',
		'jobs',
		'pro',
		'upload',
		'search',
		'login',
		'signup',
		'about',
		'stations',
		'feed',
		'tags',
	]);

	const TRAILING_SEGMENTS = new Set([
		'likes',
		'reposts',
		'comments',
		'recommended',
		'sets',
		'popular-tracks',
		'albums',
		'tracks',
		'followers',
		'following',
	]);

	const LOGO_PADLOCK = (shackle) => `
  <path d="M22 30V19a10 10 0 0 1 20 0v-1" fill="none" stroke="${shackle}" stroke-width="5" stroke-linecap="round"/>
  <rect x="12" y="28" width="40" height="29" rx="6" fill="#ff6b35"/>
  <path d="M32 34v14m-5.5-5.5 5.5 5.5 5.5-5.5" fill="none" stroke="#0a0a0f" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>`;

	const LOGO_ICON = `
<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="16" height="16">
  <rect width="64" height="64" rx="14" fill="#0a0a0f"/>${LOGO_PADLOCK('#f0f0f5')}
</svg>`;

	// The logo's padlock without its tile, cropped to the glyph, for the injected
	// download buttons: it says the button is ours, like the store favicons beside
	// it, and the shackle follows SoundCloud's icon color in light and dark themes.
	const BUTTON_ICON = `
<svg viewBox="6 6 52 52" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${LOGO_PADLOCK('currentColor')}
</svg>`;

	const STORE_SERVICE_ATTR = 'data-sc-gate-dl-store-service';
	/** Both choices of the panel's toolbar; options are value, dialog label, toolbar label. */
	const OUTPUT_FORMAT = {
		key: 'sc-gate-dl-output-format',
		title: 'Output format',
		control: 'sc-gate-dl-format',
		fallback: 'mp3-320',
		options: [
			['mp3-320', 'MP3', 'MP3'],
			['m4a-aac', 'M4A (AAC)', 'M4A (AAC)'],
			['flac', 'FLAC', 'FLAC'],
			['original', 'Original file', 'Original'],
		],
	};
	const BROWSER_MODE = {
		key: 'sc-gate-dl-browser-mode',
		title: 'Browser mode',
		control: 'sc-gate-dl-browser-mode',
		fallback: 'headed',
		options: [
			['headless', 'Headless', 'Headless'],
			['xvfb', 'Invisible headed (Xvfb)', 'Xvfb'],
			['headed', 'Visible headed window', 'Visible'],
		],
	};

	function getChoice({ key, fallback, options }) {
		const stored = GM_getValue(key, fallback);
		return options.some(([value]) => value === stored) ? stored : fallback;
	}

	/** Saves a choice and restarts the panel's track with it. */
	function setChoice(choice, value) {
		if (value === getChoice(choice)) return;
		GM_setValue(choice.key, value);
		const panel = document.getElementById(PANEL_ID);
		if (!panel) return;
		panel.querySelector(`.${choice.control}`).value = value;
		if (!panel.hidden) loadTrackIntoPanel(panel, panel.dataset.trackUrl);
	}

	const getAutoClose = () => GM_getValue(AUTO_CLOSE_KEY, true);
	const getAlwaysOpenTab = () => GM_getValue(ALWAYS_OPEN_TAB_KEY, false);

	function registerToggle(label, key, get) {
		const id = GM_registerMenuCommand(
			`${label}: ${get() ? 'ON' : 'OFF'}`,
			() => {
				GM_setValue(key, !get());
				GM_unregisterMenuCommand(id);
				registerToggle(label, key, get);
			},
		);
	}

	function registerMenuCommands() {
		GM_registerMenuCommand('Configure server…', configureWebuiBase);
		GM_registerMenuCommand('Feed position controls…', toggleFeedNavigator);
		GM_registerMenuCommand('Choose output format…', () =>
			openChoiceDialog(OUTPUT_FORMAT),
		);
		GM_registerMenuCommand('Choose browser mode…', () =>
			openChoiceDialog(BROWSER_MODE),
		);
		registerToggle(
			'Always open downloads in new tab',
			ALWAYS_OPEN_TAB_KEY,
			getAlwaysOpenTab,
		);
		registerToggle(
			'Auto-close after browser download',
			AUTO_CLOSE_KEY,
			getAutoClose,
		);
	}

	function unwrapStoreUrl(href) {
		try {
			const url = new URL(href, document.location.href);
			if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
			if (url.hostname.toLowerCase().replace(/^www\./, '') !== 'gate.sc') {
				return url.href;
			}
			const wrapped = url.searchParams.get('url');
			if (!wrapped) return url.href;
			const destination = new URL(wrapped);
			if (
				destination.protocol !== 'https:' &&
				destination.protocol !== 'http:'
			) {
				return url.href;
			}
			return destination.href;
		} catch {
			return null;
		}
	}

	/**
	 * Links that the app can download from, as host and path without `www.` and a
	 * trailing slash. The icons are embedded, so that browsing SoundCloud does not
	 * contact these sites.
	 */
	const STORE_SERVICES = {
		hypeddit: {
			page: /^hypeddit\.com(?:\/|$)/,
			icon: 'data:image/webp;base64,UklGRlYEAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSCIBAAARb6CgjSQ1dQaY7yEiAqyTGj/OWhCg3LatatmfV6W7JgaJ+BFd8kciuiRPbg3a9xKWIDvNLTp3/5pr52E5ov8K3LZReozjPQKO0ndaKoOkNN2RmzEByo9JcjbqRfqARhmM+Nq2Ii+/yOc2T11Q5HOL+c6JAfO9+bzORfDT+NP68qjMQuu9QchBJ8ibBE9IBjGH9iz1pfdJHpY5ZLknWYwAvYq8rPXKngB2PKIDmPwiG4Ervw41vU7ghfMRoLA6FQXKV1bjQPqNI8Ar+wGM8zkOFBRTAK7/CdRWVsrA8/NSswzkZQjIF6Gv/Ed2kfuPyN+wpdgp90+RP3+SzwnL/4MyuIOnGPGEiIsJcXyFjUdg0hO/4niX5wdxPhHnn/D5SpzfAFZQOCAOAwAAkBEAnQEqMAAwAD6tRJtJpiOioTVaqADAFYlsALElQX4BxCk00As+nxWsIlW9I/ebse/QDtAeYBzgPMB5s3+A/1XTGdZX6AH6Aem5+2/wQfuN6N13x/dG6DDBfp2vuTAEMsaf5bidOXmq32brOcuaf+bNPawi6/IUW8MRMvwyeZuuxAH868Bmo9SrwDjvgKS+mLeZ9MAA/vx5z4yunNmmIY/B0aw+miby+ZioObLZ7mcAiOmwO0Xyr+jcsB+uDwR53IQw/O06bHxi+ueeFeKmiqMtpTZ7OLtBx1gF/4kg+Z9rg/kjQ7gYRP2C+r0N84cLnJ44h2HA3quRSN6xNUWqw6i01glEqJw6CdO0PmBBbyYIXeVMAMjVMcflmOdSgSadeSilcN8gEZrakdc8KeqlfWtYBRNalXLIFpBjQMkodlred5cDpGrB6xz/8BuEN5jahWIwRFI+NFoigZ9Z+Wcy1gBnmXRWe8aL5qVIsl3uFTaJZWIt8LsTmdqcOxJBDu9n756/B5ao/uRr+1g+vknJjt5JgM/AWfUgjr6HJhebHH5/2Vp2a/O6YsPaPslz/9Jv8VLz/0uz7q1LPPanmgmb9lP+fl+it//SDi/bmejWY0kpKhQq7HeomUHA47IIfSKB0Q80drfpF5afVFF+r093P9Tqsk0o7RqkM+HjHehGkpjM8qA4T8Snk0q4nkkt3fhjNkkt3gFUOFcjX0cCBD/rnVuMhKgEAG9qhunroy9olFW99+trTgk60s7xQFmVTgjEK/6kHNVZaUmqUP+dx/E94iW5x3XMXEKOLvDoP4mVmtgMT5T/i/zxQNftGoPWQ/4P2U6zIIe6CDICtCzwncQv7WK7UarUpw0FPyZpBq5MLvnDIBV+ozTNZCpCyJ8LTebqsEZL7LuKdsPzVPZgMJUlBzEu18FluZlUomm/gS4K7TnZXOKV1DY9Xe/85Zs7dPfqa6T5GE/OATVaKt1hApchv9Kz/LFrT7jxrdn6o1omJtQG/u9vdyrB0qZCHn9ryv2XXy6EDXHawql36iZogAA=',
		},
		droploud: {
			page: /^droploud\.com\/(?:gate|track)\/[0-9a-f-]+$/i,
			icon: 'data:image/webp;base64,UklGRmwBAABXRUJQVlA4IGABAADQBwCdASowADAAPrVUpE6nJCMiJzgIAOAWiWwAt+ucw+eMcSlEIze5lMI9aKQR0xos1zOE7sQw22pyHt6XLRRujkctbucygAD++Kyo+mn2T3CJdH+o7Sj/u6kT/5+Z8782/WGbZaOr/FRP3Aew113HJB8LndGspcjo30+AI5z6kO7yZxItOwFLNkIpHz35G3fw5dR17hovcf/hHaKjrLOXkp/qizKnX72+oIlSfP3nP3ZduLg94+osL+4QCKSzPdiawrMXB72SA3+Vec1sC2UA+mawFrkyiPP8KcdP1OAQ0xPv8NjJYcd4qK6HKMwYsQrSUVdxy5Qm/OsA4LhVQclXs7Xr65+3tbDAnw3fADuw6i5W3t4T3TFHDDXRZGxRu3ty/ax62vw98fGKqflbpVGMYRypAWBdJU+MUBb8fmoqCy5dIG1oMG3VzMWxZU4Dh55bs77nRZPyAUFam4iWAAAA',
		},
		gaterush: {
			page: /^gaterush\.me\/[\w-]+$/,
			icon: 'data:image/webp;base64,UklGRoQDAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSFICAAARb6CgbRs2VAhnfxERSEenKyP0hKxt2wzJHdBbwxz22rbNaHdj27Zt27Zt25mjOOk6yySDen/NdPVsRP8nANpsB1YeQmfecWUHB6N6bUI0w03XDqYZP5hkLwcvpesLU1fwirBl7MdX9g/y8i8ORkcfh274E4efkpGLZ/5hq267dAVoLRV9ibobvllKQ7IrrKvFiSVfabeLISxuupd3DdjafO5gQsTfrjtKwrZIHhEA/vl+RnfIAcBPloR980I0dYsFALyM6JpziovDmlQABpaTTarpw0VO+a850seB4YnVSs7ifZJTvmooJ4nlR2apIzepSA5uf6eh9EynycF+kpRJyA5ozK5tiiwOkZQTBLDik+XG+nwjQDmLpGwWiAFiLAWAHVz0iuQkgeEPxs9ZZzkvHjA+5gXJJ07gK21edvaL2fiKZHFvGEE7LDUfDvaTi2dOwnBl2jkS4BQ/ffmBIbhx+Sfl53CEfGje5JGVBwpvcwlOxQdlQ30g4krM7upfsrFuluIVUVNtTsJuFfFEAO0h+UeR0oW2QaJN0TIZgJ+WXVHtwStab0FHr4CVLx5oD2uk85VJ7eW+s3/R2qR3utJRKlrLxoAXd5TOpnTOcCN7dCA6eiAA3OiEMgAw3nTCFADZ91RUh8NLABg/GXXyqyEA0H7/4M8ovMNLI2CIHVGkGE4L4JUd+ZGp0I4IUyrNkREqRXdL+Qq/a6YYIbcue3Q+vvLJb17ZzcHYJ3QAjCCTb7BbmypFLGxP52FxgynVphtRDp8Xh69PnG2L0JnvipDt1AFWUDggDAEAAPAHAJ0BKjAAMAA+tUifSackIqIuO/sw4BaJaGfkVC1An1XoGLUYedQB0pAGwAVsBRbOBlw6agEHqdFXB5WYl9UonAweziL0AAD7P/8ID/9IKn/f097cP9+qe3KWnAkheRSkZPYo2l90e7G6eZ07rvIBVnWLioAvUVObIczOkliwMjTO7mLHof9Zcld+5UYP3mSv2ZQ0mz+Kpek0k46BUJcWSaNrmXTW17HYDQChnKZto5Fg94LYECEgzxd+Q4eRPkJRMAgeBhH/ke+bT8krGZYLrt3GJas0jX9tfdYO60/4RCfGYde5pJ14geg3ZM9k2Wwzq3Jod+pLbuznSp6p/+5q6A4pVVS+ctahAAA=',
		},
		downloadgater: {
			page: /^downloadgater\.com\/g\/[\w-]+$/,
			icon: 'data:image/webp;base64,UklGRj4CAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSGIBAAARb6AgbQMWzsJfRATUPWJTi5C7bZvpR+/8kvQTo7Jtc3XKNTuzy1a2bdu291TLYOrgzPvXZHC6tBH9nwDMIBvXLS2OI//gKPkzSHg1POF0tT3dY/UwyR+jJG+WuMiDEclXRatJMgyEpeGJJslbol+TpNqcblg4TOMt0U/zzRJAbovoxzAQjzTjoFoZMR6GOi5l2v7PtvOLS7g88cugye78S9oStgq85845yF8yxSrIocjUBeAcTwmgP2IOgN+mXADzyWzgA1UygHumPABykluRP8VbAsB70640AB+oUvaRlQAKJkw8UQzUT3HVOF8lAYNfaeHLNoH9kWJYBjk0QgeqFQmsuXqsBPmXNJ3IExmQAgNfaVaTFr5sFXLNCK2nFg5bqK4/07TezETDY21yVZvTAciDkU8YCBgXDrvdLIG94Ym2qe3pcJUHI1MYJOC5cHjazVL4N1z+/mJTOuKUqakCM0hWUDggtgAAAHAFAJ0BKjAAMAA+pUKZSaYjoqE1SADAFIloAMz/J/uETE/JP+ZxsyyUP9aCsi+ajqPiZwAA/vC2t/+RhR/3WktISPsre/3Moc5hfRR9gdaTBAyvQLdnKMjhVXeV0uHYvd85U0g0K3oJ1OgYSYlv35BaV8iInedoesFEt64ETkaTow9N9YS/4Atd/+Wak7GrkO+vI5T2s8YSk4GKRtxFDkzuKnGzJTQYeug/fD+zUS4d564AoAAA',
		},
		stillhype: {
			page: /^stillhype\.io\/g\/[\w-]+$/,
			icon: 'data:image/webp;base64,UklGRg4CAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSHYAAAARR6CokRQ2eQ4KTQMWeBIRAW7pbwpOa217mpcyQPd9BA4WhyZ9g/w+dYG/bM4TGxXRf4EAQQMRUnZ8hx3vUyRJBx92/Y6SFheAJpWeAbmqcQwTbwFaPyizpdwcxXjKN/w95b3wvniPvF/eO/8D/gn/zw+/wn8TVlA4IHIBAAAQCgCdASowADAAPrVQnkunJKKhpy2w4BaJbACzBQA0EF2n2A0xm2A3DH+m3zDeYwZYAWXdT1N6+tDYs218IirnGGPN/bk/uhvPmPR4jIpsWFhc+3CI7zjPwAD+isSin4oUbWy4yK5v8Wj9l5h+tCJw7mP9Dg/pcx/4mz/pNnC1E+MJ0W1UqqXG6vId+llcJn2qGC/CbYV+/IVfkhhHShj2yzp3tkuA5eUDlye/aV0zWBM38lHFx1nltqLNNgd0xkyfKzofYnTJIZfADggM2cRMkISoHRT5pUGUE4k+WmAOdgNn6XglO0KFZb2RtSuQQDDJNe5prG5GERdSO3CvBWA3Q3GqIqeSm/gyViUmVXBqR4KlW83m2hZIQrDkrcstQDMnuyMyPl/0AMczA+mA56BkTIQo4Irct111hpPlvkhYKOC6GUqhd8AzPQMGlDpPF5Iodz9EWm9tATlL3NBo25ZZNzTEBZVGcKpIK0pfHX6mQAAA',
		},
		pumpyoursound: {
			page: /^pumpyoursound\.com\/f\/[\w-]+\/[\w-]+\/\d+$/i,
			icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23f60' stroke-width='1.6' stroke-linecap='round'%3E%3Cpath d='M12 6.2V3.8m0 0c.8-.6 1.7-.8 2.6-.6M12 6.4c-1.6-.9-4.2-.9-6 .4-2.4 1.7-3 5-1.9 7.8 1.1 2.9 3.9 4.8 7.9 4.8s6.8-1.9 7.9-4.8c1.1-2.8.5-6.1-1.9-7.8-1.8-1.3-4.4-1.3-6-.4ZM8.2 7.2c-1.5 2.6-1.5 7.4.3 11.4M15.8 7.2c1.5 2.6 1.5 7.4-.3 11.4'/%3E%3Cpath d='M10.8 10.6v4.8l3.8-2.4Z' fill='%23f60'/%3E%3C/svg%3E",
		},
		mypresskit: {
			page: /^mypresskit\.info\/gate\/[\w-]+$/i,
			icon: 'data:image/webp;base64,UklGRoQCAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSHkBAAARb6CgbRs2VATdvxERMN9kzLnUC+Bq236++cK51mQrnd3NmmwchrG5HW27nZJ0M/5r+H9PJv/v9+t3CBH9Z+S2jSONffLWlE+Q5ngitw4SnWegSkRcBNi1Seg0AcMl4RAA0iW8WwxIkjAgC+pNC8P5PxuAMHjjtEqSP1lQbxqTpijYwGtCUBS8Ydc2JwkaopiizHCM1yQtlV/AINERACzr1PDFn+2JcumNEiLaYsXeSVKsqXDcktdU1fANhpt9XNbERTSmZPIovrWrFX9GTI5jqA1R+QSAKtZu/eTM8882OS2KraJqz65D5Vj57gijUNPPqPLcF4sVm26oOVX1EQAD8dqhBnsQjf0AxnZ3jo0PNXcyEXXFBPh7Lc1C25guXupma9hVK1JL+qQ165nSgjfL/80P8OqgAF6TJONcRCG0isZ/JT6CdNm6NJqGU7ZeBnZt0n0ZkO+XeB9d0v29tRHJggEiYZBBJAzcRJKADbXkHAMtJMITvnVqIABWUDgg5AAAAPAIAJ0BKjAAMAA+lTKVSaWioiE8ffgAsBKJbADDMQA0AG8792sMC5AN4A3AH7Ab4B/UP8Z1gHoAeUB7GP7eejgD2dsHbyqfx5HnarPsccIAAP7ywf/8P3/+HI//8IEt/yKosDQoXOt/ejf8fgO/f//6p6H+WYgwT/iODm/ds3HIUulEH5ibfb5URWN4gHlVUWYMf/SFvD4xVG0ktxEetjIujBdnqR20L6J/5sPTqtGi+PnmKdXHt3zbb/fLBl8yYNJG6opeVhevDCr2ZjJR69ZxuMpoOWc00u4p8ZiBlJO16wAAAA==',
		},
		fangate: {
			page: /^(?:app\.)?fangate\.eu\/tracks\/[\w-]+$/,
			icon: 'data:image/webp;base64,UklGRtQCAABXRUJQVlA4WAoAAAAQAAAALwAALwAAQUxQSGUCAAARb6AgbQMWz0L3IiLExp5krSFZ27Yzkt4/pW2q3b3K2DOFsW20ObZt27btmba7J6sx/mUpyXs0KV1zBBH9nwAk6Z+eiXSqqzr/fcpOg3rbIvcfFKmdskjmn3SntMIkKedqY1LxxUhSz8IZkZzayrhurBTepHZY8QZCxalRSiItSpKPz/1ZAmgllxyATwBT13SQpCw7v3YO/Hce9AP8r13AK4v22lPWYYGbowJCRZHhBrQ1e80vpJ7RuhjwC2AV8NINAIXWOVI6/TmI2+FQC5225s0t5BMF8TXz4KzJCgDtQdAgq2ZPUaDGudxnha0o+xX5pPXKCicKKwXU6OGRL10AvEUmWWUu0QS0bgVYuT74vQCA7zf5pJWDBKBeAKDtPX/KA2jtJKsM9uspULgYwAnZTxXQ2qTF2mBMzggAL8bbNgPArgNlBi9Ps/SZvYGv8wGU9LZ5xXLyySvqo7MFQlcAtD1U4O8NNJOLI+TsUifCMttbbHJ0j1+HgQg5yyLLXnsQ5uMPJuWFDxwI1WDtLVKWhuYhRLueefqhAz6Li0OkXhbVXV/jcJPwAoXkaIOsnWUw/0U8jgHgM/VVtFl0tyTQnQBatjSR1Css2auz+6Npe6IAmJwbJinLqWdMC/YsMUgOhF0zSXIN5cOPHy+MXGmyVokXIyl3M66sus2xiH/Tdioe5Zx3jgRaLCmrtjcSnyTl6Xi1+z46klCj5Jl4/NwXye6wuDeB7kxK/cH9CRYj+RXWwXjSlQK+b7LiLEaqhYdMm3SnhNUx22akrn0nKXPSgB0kj4h0qFEyF2ldYR4R6cHKHPyHAFZQOCBIAAAAUAQAnQEqMAAwAD6tSJ1JpiQioTHIAMAViWkAAIptSZM7P7aAzRjLO506YAD+7nA//qyf/6rE//6pALP6tCQnf0VANP/WOAAA',
		},
		backyardmix: {
			page: /^gate\.backyardmix\.club\/g\/[\w-]+$/,
			icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%233C4DE6'/%3E%3Ctext x='16' y='21' text-anchor='middle' font-family='sans-serif' font-size='13' font-weight='800' fill='%23fff'%3EBM%3C/text%3E%3C/svg%3E",
		},
		artistfy: {
			page: /^artistfy\.io\/gate\/[\w.-]+$/,
			icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 48 48'%3E%3Crect width='48' height='48' rx='12' fill='%232E6BFF'/%3E%3Crect x='11' y='27' width='5' height='10' rx='2.5' fill='%23fff'/%3E%3Cpath d='M24 11L33 37H27.5L24 26L20.5 37H15Z' fill='%23fff'/%3E%3Crect x='32' y='23' width='5' height='14' rx='2.5' fill='%23fff'/%3E%3C/svg%3E",
		},
		bandcamp: {
			page: /^(?:[^/]+\.)?bandcamp\.com(?:\/(?:track|album)\/[^/]+)?$/i,
			icon: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cpath fill='%231DA0C3' d='M10 7h22L22 25H0z'/%3E%3C/svg%3E",
		},
	};

	function storeServiceForUrl(href) {
		const { hostname, pathname } = new URL(href);
		const page = (hostname + pathname).replace(/^www\.|\/$/g, '');
		return (
			Object.keys(STORE_SERVICES).find((key) =>
				STORE_SERVICES[key].page.test(page),
			) ?? null
		);
	}

	function decorateStoreLink(anchor) {
		if (isOurNode(anchor)) return;
		const destination = unwrapStoreUrl(anchor.href);
		if (!destination) return;
		const serviceKey = storeServiceForUrl(destination);
		if (!serviceKey) {
			anchor.removeAttribute(STORE_SERVICE_ATTR);
			anchor.style.removeProperty('--sc-gate-dl-store-icon');
			return;
		}
		if (destination !== anchor.href) anchor.href = destination;
		anchor.setAttribute(STORE_SERVICE_ATTR, serviceKey);
		anchor.style.setProperty(
			'--sc-gate-dl-store-icon',
			`url("${STORE_SERVICES[serviceKey].icon}")`,
		);
	}

	function normalizeTrackUrl(href) {
		try {
			const url = new URL(href, document.location.href);
			const host = url.hostname.replace(/^www\./i, '').toLowerCase();
			if (
				host !== 'soundcloud.com' &&
				host !== 'm.soundcloud.com' &&
				host !== 'on.soundcloud.com'
			) {
				return null;
			}
			let parts = url.pathname.split('/').filter(Boolean);
			// New logged-in listen layout uses /n/artist/track
			if (parts[0]?.toLowerCase() === 'n' && parts.length >= 3) {
				parts = parts.slice(1);
			}
			while (
				parts.length > 2 &&
				TRAILING_SEGMENTS.has(parts[parts.length - 1].toLowerCase())
			) {
				parts = parts.slice(0, -1);
			}
			if (parts.length === 3 && parts[2].toLowerCase().startsWith('s-')) {
				parts = parts.slice(0, 2);
			}
			if (parts.length < 2) return null;
			if (RESERVED_FIRST.has(parts[0].toLowerCase())) return null;
			// Playlists / albums: /artist/sets/slug — not a single track
			if (parts[1].toLowerCase() === 'sets') return null;
			if (TRAILING_SEGMENTS.has(parts[1].toLowerCase())) return null;
			return `https://soundcloud.com/${parts[0]}/${parts[1]}`;
		} catch {
			return null;
		}
	}

	/** Only the real page location — meta tags / embeds can be /n/... or wrong. */
	function pageTrackUrl() {
		return normalizeTrackUrl(document.location.href);
	}

	/** Feed/search cards only — track pages use the current URL. */
	function trackUrlFromCard(el) {
		const trackItem = el?.closest?.('.trackItem');
		const trackItemTitle = trackItem?.querySelector(
			'a.trackItem__trackTitle[href]',
		);
		if (trackItemTitle instanceof HTMLAnchorElement) {
			const trackItemUrl = normalizeTrackUrl(trackItemTitle.href);
			if (trackItemUrl) return trackItemUrl;
		}
		const closest = el?.closest?.(
			'.sound, .soundList__item, .userStreamItem, .searchItem__trackItem, .listenContext',
		);
		if (!closest) return null;
		const sound = closest.matches('.sound')
			? closest
			: closest.querySelector('.sound') || closest;
		if (feedTrackUrlCache.has(sound)) return feedTrackUrlCache.get(sound);
		let trackUrl = null;
		const titleLink = sound.querySelector(
			'a.soundTitle__title, a[href][class*="soundTitle"]',
		);
		if (titleLink?.href) {
			const fromTitle = normalizeTrackUrl(titleLink.href);
			if (fromTitle) trackUrl = fromTitle;
		}
		if (!trackUrl) {
			for (const a of sound.querySelectorAll('a[href]')) {
				const fromA = normalizeTrackUrl(a.href);
				if (!fromA) continue;
				trackUrl = fromA;
				break;
			}
		}
		if (trackUrl) feedTrackUrlCache.set(sound, trackUrl);
		return trackUrl;
	}

	function isFeedPage() {
		return /^\/(?:you\/stream|feed)\/?$/i.test(document.location.pathname);
	}

	function feedCards() {
		const sounds = Array.from(
			document.querySelectorAll(
				'.userStream .sound, .stream__list .sound, .soundList__item .sound',
			),
		);
		return sounds.length > 0
			? sounds
			: Array.from(
					document.querySelectorAll('.soundList__item, .userStreamItem'),
				);
	}

	function findFeedCard(trackUrl) {
		const normalized = normalizeTrackUrl(trackUrl);
		if (!normalized) return null;
		return (
			feedCards().find(
				(card) =>
					trackUrlFromCard(card) === normalized ||
					Array.from(
						card.querySelectorAll('a.trackItem__trackTitle[href]'),
					).some((link) => normalizeTrackUrl(link.href) === normalized),
			) || null
		);
	}

	function feedTimestamp(card) {
		const time = card.querySelector('time[datetime]');
		if (!(time instanceof HTMLTimeElement)) return null;
		const timestamp = Date.parse(time.dateTime);
		return Number.isFinite(timestamp) ? timestamp : null;
	}

	function loadFeedCheckpoints() {
		return JSON.parse(
			GM_getValue(FEED_CHECKPOINT_KEY, '{"newer":null,"older":null}'),
		);
	}

	function persistFeedCheckpoints(checkpoints) {
		GM_setValue(FEED_CHECKPOINT_KEY, JSON.stringify(checkpoints));
	}

	function resetFeedCheckpoint(direction) {
		const checkpoints = loadFeedCheckpoints();
		checkpoints[direction] = null;
		persistFeedCheckpoints(checkpoints);
		setFeedStatus(
			`${direction === 'newer' ? 'Up' : 'Down'} position reset. The next eligible played track will seed it.`,
		);
		updateFeedNavigator();
	}

	function checkpointLabelFromCard(card, url) {
		const normalizedUrl = normalizeTrackUrl(url);
		const title = Array.from(card.querySelectorAll('a[href]'))
			.find(
				(link) =>
					!link.matches('.soundTitle__username, [class*="username"]') &&
					normalizeTrackUrl(link.href) === normalizedUrl &&
					link.textContent?.trim(),
			)
			?.textContent?.trim();
		const artist = card
			.querySelector('.soundTitle__username')
			?.textContent?.trim();
		return title && title !== artist
			? artist
				? `${artist} — ${title}`
				: title
			: trackLabelFromUrl(url);
	}

	function shouldAdvanceCheckpoint(
		saved,
		card,
		candidateTimestamp,
		direction,
		candidateUrl,
	) {
		if (!saved || saved.url === candidateUrl) return true;
		if (saved.feedTimestamp != null && candidateTimestamp != null) {
			return direction === 'newer'
				? candidateTimestamp >= saved.feedTimestamp
				: candidateTimestamp <= saved.feedTimestamp;
		}
		const savedCard = findFeedCard(saved.url);
		if (!savedCard) return false;
		const cards = feedCards();
		const candidateIndex = cards.indexOf(card);
		const savedIndex = cards.indexOf(savedCard);
		if (candidateIndex < 0 || savedIndex < 0) return false;
		return direction === 'newer'
			? candidateIndex <= savedIndex
			: candidateIndex >= savedIndex;
	}

	function isFeedNavigatorOpen() {
		const nav = document.getElementById(FEED_NAV_ID);
		return Boolean(nav && !nav.hidden);
	}

	function saveFeedCheckpointFromCard(card, playedUrl = null) {
		if (!isFeedNavigatorOpen() || !isFeedPage()) return;
		const feedCard = card.matches('.sound')
			? card
			: card.querySelector('.sound') || card;
		const url =
			(playedUrl ? normalizeTrackUrl(playedUrl) : null) ||
			trackUrlFromCard(feedCard);
		if (!url) return;
		const timestamp = feedTimestamp(feedCard);
		const label = checkpointLabelFromCard(feedCard, url);
		const checkpoints = loadFeedCheckpoints();
		const candidate = {
			url,
			label,
			feedTimestamp: timestamp,
		};
		let changed = false;
		let advanced = false;
		for (const direction of ['newer', 'older']) {
			const saved = checkpoints[direction];
			if (
				!shouldAdvanceCheckpoint(saved, feedCard, timestamp, direction, url)
			) {
				continue;
			}
			advanced = true;
			if (saved?.url === url) {
				if (saved.label !== label) {
					checkpoints[direction] = { ...saved, label };
					changed = true;
				}
			} else {
				checkpoints[direction] = candidate;
				changed = true;
			}
		}
		const status = document.querySelector(
			`#${FEED_NAV_ID} .sc-gate-dl-feed-status`,
		);
		if (
			!advanced &&
			timestamp != null &&
			checkpoints.newer?.feedTimestamp != null &&
			checkpoints.older?.feedTimestamp != null
		) {
			// Only plays above "up" or below "down" move a position.
			setFeedStatus(
				`${FEED_SKIP_NOTICE} “${label}” is between your up and down positions. Reset one to save from here.`,
			);
		} else if (advanced && status?.textContent?.startsWith(FEED_SKIP_NOTICE)) {
			setFeedStatus('');
		}
		if (changed) {
			persistFeedCheckpoints(checkpoints);
			updateFeedNavigator();
		}
	}

	function updateFeedPlaybackOrigin(
		currentOrigin,
		feedCardUrl,
		outsidePlaybackSelection,
	) {
		if (feedCardUrl) return feedCardUrl;
		return outsidePlaybackSelection ? null : currentOrigin;
	}

	let lastRecordedPlayingUrl = null;
	let feedPlaybackOriginUrl = null;

	function recordPlayingFeedTrack() {
		if (!isFeedPage()) {
			feedPlaybackOriginUrl = null;
			lastRecordedPlayingUrl = null;
			return;
		}
		if (!isFeedNavigatorOpen() || !feedPlaybackOriginUrl) return;
		const playing = document.querySelector(
			'.playControls .playControl.playing, .playControls__play.playing, .playControls button[title^="Pause"], .playControls button[aria-label^="Pause"]',
		);
		if (!playing) {
			lastRecordedPlayingUrl = null;
			return;
		}
		const link = document.querySelector(
			'.playbackSoundBadge__titleLink[href], .playbackSoundBadge a[href][class*="title"]',
		);
		const url =
			link instanceof HTMLAnchorElement ? normalizeTrackUrl(link.href) : null;
		if (!url || url === lastRecordedPlayingUrl) return;
		const card = findFeedCard(url);
		if (card) {
			saveFeedCheckpointFromCard(card, url);
			lastRecordedPlayingUrl = url;
			feedPlaybackOriginUrl = url;
		}
	}

	let feedSearchToken = 0;
	let feedSearchActive = false;

	function setFeedStatus(message) {
		const status = document.querySelector(
			`#${FEED_NAV_ID} .sc-gate-dl-feed-status`,
		);
		if (status) status.textContent = message;
	}

	function updateFeedNavigator() {
		const nav = document.getElementById(FEED_NAV_ID);
		if (!nav) return;
		const checkpoints = loadFeedCheckpoints();
		const resumeNewer = nav.querySelector('.sc-gate-dl-feed-resume-newer');
		const resumeOlder = nav.querySelector('.sc-gate-dl-feed-resume-older');
		const cancel = nav.querySelector('.sc-gate-dl-feed-cancel');
		const find = nav.querySelector('.sc-gate-dl-feed-find');
		const resetNewer = nav.querySelector('.sc-gate-dl-feed-reset-newer');
		const resetOlder = nav.querySelector('.sc-gate-dl-feed-reset-older');
		const updateResumeLink = (link, checkpoint, label) => {
			link.hidden = feedSearchActive;
			link.textContent = checkpoint
				? `Resume ${label}: ${checkpoint.label}`
				: 'No listened track saved yet';
			link.title = checkpoint?.url || '';
			if (checkpoint) {
				link.removeAttribute('aria-disabled');
				link.href = checkpoint.url;
			} else {
				link.setAttribute('aria-disabled', 'true');
				link.removeAttribute('href');
			}
		};
		updateResumeLink(resumeNewer, checkpoints.newer, 'farthest up');
		updateResumeLink(resumeOlder, checkpoints.older, 'farthest down');
		resetNewer.disabled = !checkpoints.newer;
		resetOlder.disabled = !checkpoints.older;
		cancel.hidden = !feedSearchActive;
		find.disabled = feedSearchActive;
	}

	function waitForMoreFeed(snapshot, token, targetUrl) {
		return new Promise((resolve) => {
			let finished = false;
			let mutationTimer = 0;
			const finish = (grew) => {
				if (finished) return;
				finished = true;
				observer.disconnect();
				window.clearInterval(bottomTimer);
				window.clearTimeout(timeoutTimer);
				window.clearTimeout(mutationTimer);
				resolve(grew);
			};
			const hasChanged = () => {
				if (token !== feedSearchToken) return finish(false);
				if (findFeedCard(targetUrl)) return finish(true);
				const cards = feedCards();
				const lastUrl = trackUrlFromCard(cards.at(-1));
				if (
					cards.length > snapshot.count ||
					(lastUrl && lastUrl !== snapshot.lastUrl) ||
					document.documentElement.scrollHeight > snapshot.height + 20
				) {
					finish(true);
				}
			};
			const observer = new MutationObserver(() => {
				if (mutationTimer) return;
				mutationTimer = window.setTimeout(() => {
					mutationTimer = 0;
					hasChanged();
				}, 100);
			});
			observer.observe(document.body, { childList: true, subtree: true });
			const bottomTimer = window.setInterval(() => {
				window.scrollTo(0, document.documentElement.scrollHeight);
				hasChanged();
			}, 750);
			const timeoutTimer = window.setTimeout(
				() => finish(false),
				FEED_LOAD_TIMEOUT_MS,
			);
		});
	}

	async function scrollToFeedTrack(trackUrl) {
		const url = normalizeTrackUrl(trackUrl);
		if (!url) {
			setFeedStatus('Enter a valid SoundCloud track URL.');
			return;
		}
		if (!isFeedPage()) {
			setFeedStatus('Open your SoundCloud Stream first.');
			return;
		}
		const token = ++feedSearchToken;
		feedSearchActive = true;
		updateFeedNavigator();
		let stalledLoads = 0;

		while (token === feedSearchToken && isFeedPage()) {
			const card = findFeedCard(url);
			if (card instanceof HTMLElement) {
				card.scrollIntoView({ behavior: 'smooth', block: 'center' });
				window.setTimeout(() => {
					if (card.isConnected) card.scrollIntoView({ block: 'center' });
				}, 450);
				card.classList.add('sc-gate-dl-feed-target');
				window.setTimeout(
					() => card.classList.remove('sc-gate-dl-feed-target'),
					2400,
				);
				setFeedStatus('Track found and centered.');
				break;
			}

			const cards = feedCards();
			setFeedStatus(
				`Loading more tracks… ${cards.length.toLocaleString()} checked`,
			);
			const snapshot = {
				count: cards.length,
				lastUrl: trackUrlFromCard(cards.at(-1)),
				height: document.documentElement.scrollHeight,
			};
			window.scrollTo(0, document.documentElement.scrollHeight);
			const grew = await waitForMoreFeed(snapshot, token, url);
			stalledLoads = grew ? 0 : stalledLoads + 1;
			if (stalledLoads >= 2) {
				setFeedStatus('Track was not found in the available feed.');
				break;
			}
		}

		if (token === feedSearchToken) {
			feedSearchActive = false;
			updateFeedNavigator();
		}
	}

	function cancelFeedSearch() {
		if (!feedSearchActive) return;
		feedSearchToken++;
		feedSearchActive = false;
		setFeedStatus('Scrolling cancelled.');
		updateFeedNavigator();
	}

	function closeFeedNavigator() {
		cancelFeedSearch();
		const nav = document.getElementById(FEED_NAV_ID);
		if (nav) nav.hidden = true;
	}

	function toggleFeedNavigator() {
		if (isFeedNavigatorOpen()) closeFeedNavigator();
		else openFeedNavigator();
	}

	function openFeedNavigator() {
		if (!isFeedPage()) {
			window.alert('sc-gate-dl: open your SoundCloud Stream first.');
			return;
		}
		let nav = document.getElementById(FEED_NAV_ID);
		if (!nav) {
			nav = document.createElement('aside');
			nav.id = FEED_NAV_ID;
			nav.setAttribute('aria-label', 'SoundCloud feed position');
			nav.innerHTML = `
				<div class="sc-gate-dl-feed-heading">
					<span>Feed position</span>
					<button type="button" class="sc-gate-dl-feed-close" aria-label="Close" title="Close">×</button>
				</div>
				<a class="sc-gate-dl-feed-resume sc-gate-dl-feed-resume-newer"></a>
				<a class="sc-gate-dl-feed-resume sc-gate-dl-feed-resume-older"></a>
				<button type="button" class="sc-gate-dl-feed-cancel" hidden>Cancel scrolling</button>
				<button type="button" class="sc-gate-dl-feed-find">Find track URL…</button>
				<div class="sc-gate-dl-feed-reset-row">
					<button type="button" class="sc-gate-dl-feed-reset-newer">Reset up</button>
					<button type="button" class="sc-gate-dl-feed-reset-older">Reset down</button>
				</div>
				<div class="sc-gate-dl-feed-status" aria-live="polite"></div>
			`;
			nav
				.querySelector('.sc-gate-dl-feed-close')
				.addEventListener('click', closeFeedNavigator);
			for (const direction of ['newer', 'older']) {
				nav
					.querySelector(`.sc-gate-dl-feed-resume-${direction}`)
					.addEventListener('click', (event) => {
						event.preventDefault();
						if (feedSearchActive) {
							cancelFeedSearch();
							return;
						}
						const checkpoint = loadFeedCheckpoints()[direction];
						if (checkpoint) void scrollToFeedTrack(checkpoint.url);
					});
			}
			nav
				.querySelector('.sc-gate-dl-feed-cancel')
				.addEventListener('click', cancelFeedSearch);
			nav
				.querySelector('.sc-gate-dl-feed-find')
				.addEventListener('click', () => {
					const input = window.prompt(
						'SoundCloud track URL to find in your feed:',
					);
					if (input?.trim()) void scrollToFeedTrack(input.trim());
				});
			for (const direction of ['newer', 'older']) {
				nav
					.querySelector(`.sc-gate-dl-feed-reset-${direction}`)
					.addEventListener('click', () => resetFeedCheckpoint(direction));
			}
			document.documentElement.appendChild(nav);
		}
		nav.hidden = false;
		updateFeedNavigator();
		recordPlayingFeedTrack();
	}

	function resolveTrackUrl(el) {
		// Listen page (classic or MUI): always prefer the address bar URL
		const fromPage = pageTrackUrl();
		if (fromPage) return fromPage;
		return trackUrlFromCard(el);
	}

	/** Playlists/albums aren't single-track downloads — skip injection there. */
	function isPlaylistOrAlbumContext(el) {
		if (el.closest('.sound.playlist')) return true;
		if (
			el.closest(
				'.l-listen-hero.playlist, .fullHero.playlist, .listenContext.playlist',
			)
		) {
			return true;
		}
		const sound = el.closest(
			'.sound, .soundList__item, .activity, [role="group"]',
		);
		if (sound?.classList.contains('playlist')) return true;
		if (
			sound?.querySelector(
				'a.soundTitle__title[href*="/sets/"], a.sound__coverArt[href*="/sets/"]',
			)
		) {
			return true;
		}
		const buy =
			(el.closest('.purchaseLink__container') || el).querySelector(
				'a[aria-label], a[title]',
			) || el;
		const label = (
			buy.getAttribute('aria-label') ||
			buy.getAttribute('title') ||
			''
		).toLowerCase();
		return /\bbuy all\b/.test(label);
	}

	const WEBUI_REACHABILITY_TIMEOUT_MS = 1_500;
	const WEBUI_RESOLVE_CACHE_MS = 30_000;
	/** Last server proven reachable. */
	let activeWebuiBase = null;
	let activeWebuiBaseAt = 0;

	function normalizeWebuiBase(value) {
		const url = new URL(value.trim());
		if (url.protocol !== 'http:' && url.protocol !== 'https:') {
			throw new TypeError('The Web UI address must use HTTP or HTTPS.');
		}
		url.search = '';
		url.hash = '';
		return url.href.replace(/\/$/, '');
	}

	function parseWebuiBases(raw, { strict = true } = {}) {
		const bases = new Set();
		for (const part of raw.split(/[\n,]+/)) {
			if (!part.trim()) continue;
			try {
				bases.add(normalizeWebuiBase(part));
			} catch (error) {
				if (strict) throw error;
			}
		}
		return bases.size > 0 ? [...bases] : [DEFAULT_WEBUI_BASE];
	}

	function getWebuiBases() {
		// Up to 1.16 the script told users to set the address by hand in
		// localStorage. Drop the fallback once those versions are gone.
		const stored =
			GM_getValue(WEBUI_BASE_KEY) ?? localStorage.getItem(WEBUI_BASE_KEY) ?? '';
		return parseWebuiBases(stored, { strict: false });
	}

	function apiOriginFromWebui(webuiBase) {
		const url = new URL(webuiBase);
		if (url.port === '4321') url.port = '3000';
		return url.origin;
	}

	/** Asks via the userscript manager — page fetch is blocked by Private Network Access. */
	function isWebuiReachable(base) {
		return new Promise((resolve) => {
			GM_xmlhttpRequest({
				method: 'GET',
				url: `${base}/`,
				timeout: WEBUI_REACHABILITY_TIMEOUT_MS,
				anonymous: true,
				// Not only 2xx: a login proxy refuses this anonymous request, although
				// the iframe gets through with its cookies.
				onload: ({ status }) => resolve(status !== 404 && status < 500),
				onerror: () => resolve(false),
				ontimeout: () => resolve(false),
			});
		});
	}

	function cachedWebuiBase() {
		const isFresh = Date.now() - activeWebuiBaseAt < WEBUI_RESOLVE_CACHE_MS;
		return isFresh && getWebuiBases().includes(activeWebuiBase)
			? activeWebuiBase
			: null;
	}

	/** Sets `activeWebuiBase`, trying the last one first while it is fresh. */
	async function resolveWebuiBase() {
		const bases = getWebuiBases();
		for (const base of new Set([cachedWebuiBase() ?? bases[0], ...bases])) {
			if (await isWebuiReachable(base)) {
				activeWebuiBase = base;
				activeWebuiBaseAt = Date.now();
				return;
			}
		}
		throw new Error(
			`None of the configured sc-gate-dl servers are reachable:\n${bases.join('\n')}`,
		);
	}

	/** A modal form with one field called `value`. `onSave` returns false to stay open. */
	function openDialog(title, body, onSave) {
		document.getElementById(DIALOG_ID)?.remove();
		const dialog = document.createElement('dialog');
		dialog.id = DIALOG_ID;
		dialog.setAttribute('aria-label', title);
		dialog.setAttribute('closedby', 'any');
		dialog.innerHTML = `
			<form method="dialog">
				<div class="sc-gate-dl-dialog-title">${title}</div>
				${body}
				<div class="sc-gate-dl-dialog-actions">
					<button type="button">Cancel</button>
					<button class="sc-gate-dl-dialog-save">Save</button>
				</div>
			</form>
		`;
		dialog
			.querySelector('button[type="button"]')
			.addEventListener('click', () => dialog.close());
		dialog.addEventListener('submit', (event) => {
			const value = new FormData(event.target).get('value');
			if (onSave(value) === false) event.preventDefault();
		});
		dialog.addEventListener('close', () => dialog.remove());
		document.documentElement.appendChild(dialog);
		dialog.showModal();
		return dialog;
	}

	function openChoiceDialog(choice) {
		const current = getChoice(choice);
		const options = choice.options.map(
			([value, label]) => `
				<label>
					<input type="radio" name="value" value="${value}"${value === current ? ' checked autofocus' : ''}/>
					<span>${label}</span>
				</label>`,
		);
		openDialog(choice.title, options.join(''), (value) =>
			setChoice(choice, value),
		);
	}

	function configureWebuiBase() {
		const current = getWebuiBases().join('\n');
		const dialog = openDialog(
			'Web UI servers',
			`<p>One address per line, tried in order before opening. Leave empty to reset to localhost.</p>
				<textarea name="value" rows="4" spellcheck="false"></textarea>`,
			(value) => {
				try {
					const bases = parseWebuiBases(value);
					if (bases.join('\n') !== current) void saveWebuiBases(bases);
				} catch {
					window.alert(
						'Enter complete HTTP(S) addresses, one per line.\nExample:\nhttp://192.168.178.57:4321\nhttp://100.x.y.z:8123',
					);
					return false;
				}
			},
		);
		dialog.querySelector('textarea').value = current;
	}

	/** Also restarts the panel's track on the new server. */
	async function saveWebuiBases(bases) {
		GM_setValue(WEBUI_BASE_KEY, bases.join('\n'));
		activeWebuiBaseAt = 0;
		const panel = document.getElementById(PANEL_ID);
		if (panel && !panel.hidden) {
			try {
				await resolveWebuiBase();
			} catch (error) {
				window.alert(error.message);
				return;
			}
			if (!panel.hidden) loadTrackIntoPanel(panel, panel.dataset.trackUrl);
		}
		window.alert(
			bases.length === 1
				? `sc-gate-dl server set to ${bases[0]}`
				: `sc-gate-dl servers (tried in order):\n${bases.join('\n')}`,
		);
	}

	/** The saved place of a window. The queue has no `height`: it fits its list. */
	function loadGeom(key) {
		try {
			const geom = JSON.parse(localStorage.getItem(key));
			if ([geom.left, geom.top, geom.width].every(Number.isFinite)) return geom;
		} catch {
			// Nothing usable is saved.
		}
		return null;
	}

	function saveGeom(el, key) {
		const { left, top, width, height } = el.getBoundingClientRect();
		localStorage.setItem(key, JSON.stringify({ left, top, width, height }));
	}

	function applyGeom(el, { left, top, width }) {
		el.style.left = `${left}px`;
		el.style.top = `${top}px`;
		el.style.width = `${width}px`;
	}

	function trackLabelFromUrl(url) {
		try {
			const parts = new URL(url).pathname.split('/').filter(Boolean);
			if (parts.length >= 2) {
				const artist = decodeURIComponent(parts[0]).replace(/-/g, ' ');
				const track = decodeURIComponent(parts[1]).replace(/-/g, ' ');
				return `${artist} — ${track}`;
			}
		} catch {
			// ignore
		}
		return url;
	}

	/**
	 * The panel still needs its track: it loads, runs, or waits for its tags or
	 * for saving. `jobId` only says that there is something left to cancel.
	 */
	function isPanelBusy() {
		return Boolean(document.getElementById(PANEL_ID)?.dataset.busy);
	}

	function isOurNode(el) {
		return Boolean(
			el.closest(`[${BUTTON_ATTR}], [${WRAP_ATTR}], #${PANEL_ID}`),
		);
	}

	function alreadyInjectedNear(anchorPoint) {
		const scope =
			anchorPoint.closest('.soundActions, .sound__soundActions') ||
			anchorPoint.parentElement;
		return Boolean(scope.querySelector(`[${WRAP_ATTR}]`));
	}

	const style = document.createElement('style');
	style.textContent = `
#${PANEL_ID} {
	position: fixed;
	z-index: 2147483646;
	display: flex;
	flex-direction: column;
	box-sizing: border-box;
	min-width: ${MIN_PANEL_W}px;
	min-height: ${MIN_PANEL_H}px;
	max-width: calc(100vw - 8px);
	max-height: calc(100vh - 8px);
	background: #0f0f12;
	border-radius: 10px;
	overflow: hidden;
	box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
	border: 1px solid rgba(255, 255, 255, 0.12);
}
#${PANEL_ID}[hidden] { display: none !important; }
#${PANEL_ID} .sc-gate-dl-toolbar,
#${QUEUE_ID} .sc-gate-dl-toolbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 8px;
	padding: 6px 8px 6px 10px;
	background: #16161c;
	border-bottom: 1px solid rgba(255, 255, 255, 0.08);
	color: #eee;
	font: 600 12px/1.2 Interstate, "Lucida Grande", Arial, sans-serif;
	cursor: move;
	user-select: none;
	flex-shrink: 0;
	touch-action: none;
}
#${PANEL_ID} .sc-gate-dl-toolbar a {
	color: #f50;
	text-decoration: none;
	cursor: pointer;
}
#${PANEL_ID} .sc-gate-dl-toolbar .sc-gate-dl-actions {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-shrink: 0;
	margin-left: auto;
}
#${PANEL_ID} .sc-gate-dl-format,
#${PANEL_ID} .sc-gate-dl-browser-mode,
#${PANEL_ID} .sc-gate-dl-server,
#${PANEL_ID} .sc-gate-dl-close {
	box-sizing: border-box;
	height: 28px;
	margin: 0;
}
#${PANEL_ID} .sc-gate-dl-format,
#${PANEL_ID} .sc-gate-dl-browser-mode {
	appearance: none;
	background: #0f0f12;
	color: #ddd;
	border: 1px solid rgba(255,255,255,0.14);
	border-radius: 6px;
	font: 500 11px/1.2 Interstate, "Lucida Grande", Arial, sans-serif;
	padding: 0 6px;
	cursor: pointer;
	max-width: 118px;
}
#${PANEL_ID} .sc-gate-dl-browser-mode { max-width: 92px; }
#${PANEL_ID} .sc-gate-dl-title {
	display: flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
}
#${PANEL_ID} .sc-gate-dl-title svg { flex-shrink: 0; }
#${PANEL_ID} .sc-gate-dl-title-text {
	min-width: 0;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
#${PANEL_ID} .sc-gate-dl-server {
	display: inline-grid;
	place-items: center;
	width: 28px;
	padding: 0;
	border: 1px solid rgba(255,255,255,0.14);
	border-radius: 6px;
	background: #0f0f12;
	color: #ccc;
	cursor: pointer;
}
#${PANEL_ID} .sc-gate-dl-server:hover { color: #fff; }
#${PANEL_ID} .sc-gate-dl-server svg {
	width: 15px;
	height: 15px;
	fill: currentColor;
}
.sc-gate-dl-toolbar .sc-gate-dl-close {
	appearance: none;
	border: 0;
	background: transparent;
	color: #ccc;
	line-height: 1;
	cursor: pointer;
}
.sc-gate-dl-toolbar .sc-gate-dl-close:hover { color: #fff; }
#${PANEL_ID} .sc-gate-dl-close {
	display: inline-grid;
	place-items: center;
	width: 28px;
	padding: 0;
	font-size: 18px;
}
#${PANEL_ID} iframe {
	flex: 1;
	width: 100%;
	border: 0;
	background: #0f0f12;
	min-height: 0;
}

/* Download queue — smaller floating window (default top-left) */
#${QUEUE_ID} {
	position: fixed;
	z-index: 2147483645;
	display: flex;
	flex-direction: column;
	box-sizing: border-box;
	max-width: calc(100vw - 16px);
	max-height: min(360px, calc(100vh - 24px));
	background: #0f0f12;
	border-radius: 8px;
	overflow: hidden;
	box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
	border: 1px solid rgba(255, 255, 255, 0.12);
}
#${QUEUE_ID}[hidden] { display: none !important; }
#${QUEUE_ID} .sc-gate-dl-toolbar {
	padding: 5px 6px 5px 10px;
	font-size: 11px;
}
#${QUEUE_ID} .sc-gate-dl-close {
	padding: 2px 6px;
	font-size: 16px;
}
#${QUEUE_ID} .sc-gate-dl-queue-list {
	list-style: none;
	margin: 0;
	padding: 4px 0;
	overflow-y: auto;
	flex: 1;
	min-height: 0;
}
/* Slim thumb without arrow buttons; touch devices keep their overlay scrollbars. */
@media not (pointer: coarse) {
	#${QUEUE_ID} .sc-gate-dl-queue-list::-webkit-scrollbar { width: 10px; }
	#${QUEUE_ID} .sc-gate-dl-queue-list::-webkit-scrollbar-track { background: transparent; }
	#${QUEUE_ID} .sc-gate-dl-queue-list::-webkit-scrollbar-thumb {
		background: rgba(255, 255, 255, 0.4) content-box;
		border: 2px solid transparent;
		border-radius: 999px;
	}
	#${QUEUE_ID} .sc-gate-dl-queue-list::-webkit-scrollbar-thumb:hover { background-color: rgba(255, 255, 255, 0.5); }
}
/* Firefox. Checks the thumb because Firefox 153 only knows ::-webkit-scrollbar. */
@supports not selector(::-webkit-scrollbar-thumb) {
	#${QUEUE_ID} .sc-gate-dl-queue-list { scrollbar-color: rgba(255, 255, 255, 0.4) transparent; }
}
#${QUEUE_ID} .sc-gate-dl-queue-item {
	display: flex;
	align-items: center;
	gap: 6px;
	padding: 6px 8px 6px 10px;
	color: #ddd;
	font: 500 11px/1.3 Interstate, "Lucida Grande", Arial, sans-serif;
	border-bottom: 1px solid rgba(255, 255, 255, 0.05);
}
#${QUEUE_ID} .sc-gate-dl-queue-item:last-child { border-bottom: 0; }
#${QUEUE_ID} .sc-gate-dl-queue-label {
	flex: 1;
	min-width: 0;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
	appearance: none;
	border: 0;
	background: transparent;
	color: inherit;
	font: inherit;
	text-align: left;
	cursor: pointer;
	padding: 0;
}
#${QUEUE_ID} .sc-gate-dl-queue-label:hover { color: #f50; }
#${QUEUE_ID} .sc-gate-dl-queue-remove {
	appearance: none;
	border: 0;
	background: transparent;
	color: #888;
	font-size: 14px;
	line-height: 1;
	cursor: pointer;
	padding: 2px 4px;
	flex-shrink: 0;
}
#${QUEUE_ID} .sc-gate-dl-queue-remove:hover { color: #fff; }

/* Resize handles — all edges + corners */
#${PANEL_ID} .sc-gate-dl-rh {
	position: absolute;
	z-index: 3;
	background: transparent;
}
#${PANEL_ID} .sc-gate-dl-rh[data-dir="n"] { top: 0; left: 8px; right: 8px; height: 6px; cursor: n-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="s"] { bottom: 0; left: 8px; right: 8px; height: 6px; cursor: s-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="e"] { top: 8px; right: 0; bottom: 8px; width: 6px; cursor: e-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="w"] { top: 8px; left: 0; bottom: 8px; width: 6px; cursor: w-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="ne"] { top: 0; right: 0; width: 10px; height: 10px; cursor: ne-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="nw"] { top: 0; left: 0; width: 10px; height: 10px; cursor: nw-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="se"] { bottom: 0; right: 0; width: 10px; height: 10px; cursor: se-resize; }
#${PANEL_ID} .sc-gate-dl-rh[data-dir="sw"] { bottom: 0; left: 0; width: 10px; height: 10px; cursor: sw-resize; }

/* Feed checkpoint and deep-scroll controls */
#${FEED_NAV_ID} {
	position: fixed;
	right: 16px;
	bottom: 72px;
	z-index: 2147483644;
	display: flex;
	flex-direction: column;
	gap: 6px;
	box-sizing: border-box;
	width: min(300px, calc(100vw - 32px));
	padding: 8px;
	background: #16161c;
	border: 1px solid rgba(255, 255, 255, 0.12);
	border-radius: 8px;
	box-shadow: 0 8px 28px rgba(0, 0, 0, 0.4);
	font: 500 12px/1.3 Interstate, "Lucida Grande", Arial, sans-serif;
}
#${FEED_NAV_ID}[hidden] { display: none !important; }
#${FEED_NAV_ID} .sc-gate-dl-feed-heading {
	display: flex;
	align-items: center;
	justify-content: space-between;
	color: #eee;
	font-weight: 700;
}
#${FEED_NAV_ID} button,
#${FEED_NAV_ID} .sc-gate-dl-feed-resume {
	appearance: none;
	display: block;
	box-sizing: border-box;
	width: 100%;
	min-height: 30px;
	padding: 6px 9px;
	overflow: hidden;
	border: 1px solid rgba(255, 255, 255, 0.14);
	border-radius: 6px;
	background: #0f0f12;
	color: #eee;
	font: inherit;
	text-align: left;
	text-decoration: none;
	text-overflow: ellipsis;
	white-space: nowrap;
	cursor: pointer;
}
#${FEED_NAV_ID} button.sc-gate-dl-feed-close {
	width: auto;
	min-height: 0;
	padding: 0 5px;
	border: 0;
	background: transparent;
	font-size: 18px;
	line-height: 1;
}
#${FEED_NAV_ID} button[hidden] { display: none !important; }
#${FEED_NAV_ID} .sc-gate-dl-feed-resume[hidden] { display: none !important; }
#${FEED_NAV_ID} button:hover:not(:disabled),
#${FEED_NAV_ID} .sc-gate-dl-feed-resume:hover:not([aria-disabled]) {
	border-color: #f50;
	color: #fff;
}
#${FEED_NAV_ID} button:disabled { color: #777; cursor: default; }
#${FEED_NAV_ID} .sc-gate-dl-feed-resume[aria-disabled] {
	color: #777;
	cursor: default;
}
#${FEED_NAV_ID} .sc-gate-dl-feed-find { text-align: center; }
#${FEED_NAV_ID} .sc-gate-dl-feed-reset-row {
	display: flex;
	gap: 6px;
}
#${FEED_NAV_ID} .sc-gate-dl-feed-reset-row button {
	flex: 1 1 50%;
	width: 50%;
	color: #aaa;
	text-align: center;
}
#${FEED_NAV_ID} .sc-gate-dl-feed-status:empty { display: none; }
#${FEED_NAV_ID} .sc-gate-dl-feed-status {
	padding: 1px 2px;
	color: #aaa;
	font-size: 11px;
}
.sc-gate-dl-feed-target {
	outline: 3px solid #f50 !important;
	outline-offset: 5px;
	transition: outline-color 300ms ease;
}

/* Popover, because SoundCloud's rows clip and stack what is inside them. Opened by
   the first hover and then shown and hidden here, so that it cannot get stuck. */
.sc-gate-dl-tip {
	inset: auto;
	margin: 8px 4px;
	padding: 4px 8px;
	border: 0;
	border-radius: 4px;
	background: #303030;
	color: #fff;
	font: 500 12px/1.3 Söhne, Interstate, "Lucida Grande", Arial, sans-serif;
	white-space: nowrap;
	pointer-events: none;
	position-anchor: --sc-gate-dl-btn;
	position-area: bottom;
	position-try-fallbacks: flip-block;
	opacity: 0;
	visibility: hidden;
	transition: 100ms ease;
	transition-property: opacity, visibility;
}
[${WRAP_ATTR}="mui"] > .sc-gate-dl-tip {
	margin-block: 4px;
	border: 1px solid #3a3a3a;
	background: #191919;
	color: #f8f8f8;
	font: 400 11px/1.4 Söhne, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
	position-area: top;
}
[${WRAP_ATTR}]:is(:hover, :has(:focus-visible)) > .sc-gate-dl-tip {
	opacity: 1;
	visibility: visible;
	transition-delay: 100ms;
	@starting-style { opacity: 0; }
}
[${WRAP_ATTR}] { anchor-scope: --sc-gate-dl-btn; }
[${BUTTON_ATTR}] { anchor-name: --sc-gate-dl-btn; }

/* Settings dialogs */
#${DIALOG_ID} {
	position: fixed;
	inset: 72px 16px auto auto;
	box-sizing: border-box;
	width: min(280px, calc(100vw - 32px));
	max-height: calc(100vh - 88px);
	margin: 0;
	padding: 14px;
	border: 1px solid rgba(255,255,255,0.12);
	border-radius: 10px;
	background: #16161c;
	color: #eee;
	box-shadow: 0 12px 40px rgba(0,0,0,0.45);
	font: 500 13px/1.35 Interstate, "Lucida Grande", Arial, sans-serif;
}
#${DIALOG_ID}:has(textarea) { width: min(360px, calc(100vw - 32px)); }
#${DIALOG_ID} .sc-gate-dl-dialog-title {
	font-weight: 700;
	margin-bottom: 10px;
}
#${DIALOG_ID} p {
	margin: 0 0 10px;
	color: #aaa;
	font-size: 12px;
	font-weight: 400;
	line-height: 1.4;
}
#${DIALOG_ID} textarea {
	display: block;
	width: 100%;
	box-sizing: border-box;
	resize: vertical;
	min-height: 88px;
	margin: 0;
	padding: 8px;
	border-radius: 6px;
	border: 1px solid rgba(255,255,255,0.16);
	background: #0f0f14;
	color: #eee;
	font: 500 12px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
#${DIALOG_ID} label {
	display: flex;
	align-items: center;
	gap: 8px;
	padding: 8px 4px;
	cursor: pointer;
}
#${DIALOG_ID} .sc-gate-dl-dialog-actions {
	display: flex;
	justify-content: flex-end;
	gap: 8px;
	margin-top: 12px;
}
#${DIALOG_ID} button {
	appearance: none;
	border: 1px solid rgba(255,255,255,0.14);
	background: #0f0f12;
	color: #ddd;
	border-radius: 6px;
	padding: 6px 10px;
	cursor: pointer;
	font: inherit;
}
#${DIALOG_ID} .sc-gate-dl-dialog-save {
	background: #f50;
	border-color: #f50;
	color: #fff;
}

/* Classic SC — sibling of cart in .soundActions (cart wrapper is ~16px and clips) */
div[${WRAP_ATTR}="classic"] {
	display: inline-flex !important;
	align-items: center;
	justify-content: center;
	vertical-align: middle;
	margin-left: 2px !important;
	width: 32px;
	height: 32px;
	overflow: visible !important;
	line-height: 0;
	flex-shrink: 0;
}
a[${BUTTON_ATTR}="classic"] {
	display: inline-flex !important;
	align-items: center;
	justify-content: center;
	width: 32px !important;
	height: 32px !important;
	min-width: 32px !important;
	min-height: 32px !important;
	padding: 0 !important;
	box-sizing: border-box;
	vertical-align: middle;
	overflow: visible !important;
}
a[${BUTTON_ATTR}="classic"] .sc-button-label {
	display: flex !important;
	align-items: center;
	justify-content: center;
	padding: 0 !important;
	width: 100%;
}
a[${BUTTON_ATTR}="classic"] svg {
	display: block;
	width: 16px;
	height: 16px;
}
a[${STORE_SERVICE_ATTR}] svg,
a[${STORE_SERVICE_ATTR}] .sc-button-icon {
	opacity: 0 !important;
}
a.soundActions__purchaseLink[${STORE_SERVICE_ATTR}],
a.sc-button-buy[${STORE_SERVICE_ATTR}] {
	position: relative !important;
	background-image: none !important;
}
a.soundActions__purchaseLink[${STORE_SERVICE_ATTR}]::before,
a.sc-button-buy[${STORE_SERVICE_ATTR}]::before {
	opacity: 0 !important;
}
a.soundActions__purchaseLink[${STORE_SERVICE_ATTR}]::after,
a.sc-button-buy[${STORE_SERVICE_ATTR}]::after {
	content: "";
	position: absolute;
	top: 50%;
	left: 50%;
	width: 16px;
	height: 16px;
	transform: translate(-50%, -50%);
	background: var(--sc-gate-dl-store-icon) center / contain no-repeat;
	pointer-events: none;
}

/* MUI listen page */
div[${WRAP_ATTR}="mui"] {
	display: inline-flex;
	vertical-align: middle;
}
button[${BUTTON_ATTR}="mui"] svg {
	display: block;
	width: 24px;
	height: 24px;
}
a[${STORE_SERVICE_ATTR}] > button {
	position: relative;
}
a[${STORE_SERVICE_ATTR}] > button::after {
	content: "";
	position: absolute;
	top: 50%;
	left: 50%;
	width: 24px;
	height: 24px;
	transform: translate(-50%, -50%);
	background: var(--sc-gate-dl-store-icon) center / contain no-repeat;
	pointer-events: none;
}

/* Fangate only ships a white logo, which vanishes on SoundCloud's light theme */
a.soundActions__purchaseLink[${STORE_SERVICE_ATTR}="fangate"]::after,
a.sc-button-buy[${STORE_SERVICE_ATTR}="fangate"]::after,
a[${STORE_SERVICE_ATTR}="fangate"] > button::after {
	background-color: #000;
	background-size: 75%;
	border-radius: 20%;
}
`;
	document.documentElement.appendChild(style);

	function clampToViewport(el) {
		const { left, top, width, height } = el.getBoundingClientRect();
		el.style.left = `${Math.max(0, Math.min(left, window.innerWidth - width))}px`;
		el.style.top = `${Math.max(0, Math.min(top, window.innerHeight - height))}px`;
	}

	function enableDrag(el, key) {
		const toolbar = el.querySelector('.sc-gate-dl-toolbar');
		let dragging = false;
		let offsetX = 0;
		let offsetY = 0;

		toolbar.addEventListener('pointerdown', (e) => {
			if (e.button !== 0) return;
			if (e.target.closest('a, button, select, label')) return;
			dragging = true;
			const rect = el.getBoundingClientRect();
			offsetX = rect.left - e.clientX;
			offsetY = rect.top - e.clientY;
			toolbar.setPointerCapture(e.pointerId);
			e.preventDefault();
		});

		toolbar.addEventListener('pointermove', (e) => {
			if (!dragging) return;
			el.style.left = `${offsetX + e.clientX}px`;
			el.style.top = `${offsetY + e.clientY}px`;
		});

		const endDrag = () => {
			if (!dragging) return;
			dragging = false;
			clampToViewport(el);
			saveGeom(el, key);
		};

		toolbar.addEventListener('pointerup', endDrag);
		toolbar.addEventListener('pointercancel', endDrag);
	}

	function enableEdgeResize(panel) {
		for (const dir of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
			const handle = document.createElement('div');
			handle.className = 'sc-gate-dl-rh';
			handle.dataset.dir = dir;
			panel.appendChild(handle);
		}

		let resizing = false;
		let dir = '';
		let startX = 0;
		let startY = 0;
		let startLeft = 0;
		let startTop = 0;
		let startW = 0;
		let startH = 0;

		panel.addEventListener('pointerdown', (e) => {
			const handle = e.target.closest('.sc-gate-dl-rh');
			if (!handle || e.button !== 0) return;
			e.preventDefault();
			e.stopPropagation();
			resizing = true;
			dir = handle.dataset.dir;
			const rect = panel.getBoundingClientRect();
			startX = e.clientX;
			startY = e.clientY;
			startLeft = rect.left;
			startTop = rect.top;
			startW = rect.width;
			startH = rect.height;
			handle.setPointerCapture(e.pointerId);
		});

		panel.addEventListener('pointermove', (e) => {
			if (!resizing) return;
			const dx = e.clientX - startX;
			const dy = e.clientY - startY;
			let left = startLeft;
			let top = startTop;
			let width = startW;
			let height = startH;

			if (dir.includes('e')) width = startW + dx;
			if (dir.includes('s')) height = startH + dy;
			if (dir.includes('w')) {
				width = startW - dx;
				left = startLeft + dx;
			}
			if (dir.includes('n')) {
				height = startH - dy;
				top = startTop + dy;
			}

			if (width < MIN_PANEL_W) {
				if (dir.includes('w')) left = startLeft + startW - MIN_PANEL_W;
				width = MIN_PANEL_W;
			}
			if (height < MIN_PANEL_H) {
				if (dir.includes('n')) top = startTop + startH - MIN_PANEL_H;
				height = MIN_PANEL_H;
			}

			width = Math.min(width, window.innerWidth - 8);
			height = Math.min(height, window.innerHeight - 8);
			left = Math.min(Math.max(0, left), window.innerWidth - width);
			top = Math.min(Math.max(0, top), window.innerHeight - height);

			panel.style.left = `${left}px`;
			panel.style.top = `${top}px`;
			panel.style.width = `${width}px`;
			panel.style.height = `${height}px`;
		});

		const endResize = () => {
			if (!resizing) return;
			resizing = false;
			clampToViewport(panel);
			saveGeom(panel, PANEL_GEOM_KEY);
		};

		panel.addEventListener('pointerup', endResize);
		panel.addEventListener('pointercancel', endResize);
	}

	function buildWebuiSrc(trackUrl, embedded = false) {
		const params = new URLSearchParams({
			url: trackUrl,
			outputFormat: getChoice(OUTPUT_FORMAT),
			browserMode: getChoice(BROWSER_MODE),
		});
		if (embedded) params.set('embedded', '1');
		return `${activeWebuiBase}/?${params}`;
	}

	function loadTrackIntoPanel(panel, trackUrl) {
		cancelActiveJob();
		panel.dataset.trackUrl = trackUrl;
		panel.dataset.busy = '1';
		panel.querySelector('iframe').src = buildWebuiSrc(trackUrl, true);
		panel.querySelector('.sc-gate-dl-open-tab').href = buildWebuiSrc(trackUrl);
	}

	/**
	 * Cancels the panel's job on the server that its iframe shows. Goes through the
	 * userscript manager: page fetch to localhost is blocked by Private Network Access.
	 */
	function cancelActiveJob() {
		const panel = document.getElementById(PANEL_ID);
		const jobId = panel?.dataset.jobId;
		if (!jobId) return;
		delete panel.dataset.jobId;
		const origin = apiOriginFromWebui(panel.querySelector('iframe').src);
		GM_xmlhttpRequest({
			method: 'POST',
			url: `${origin}/api/job/${encodeURIComponent(jobId)}/cancel`,
			anonymous: true,
		});
	}

	window.addEventListener('pagehide', cancelActiveJob);

	function closePanel() {
		window.clearTimeout(autoCloseTimer);
		const panel = document.getElementById(PANEL_ID);
		// Before blanking the iframe, whose address names the job's server.
		cancelActiveJob();
		panel.querySelector('iframe').src = 'about:blank';
		delete panel.dataset.trackUrl;
		delete panel.dataset.busy;
		panel.hidden = true;
	}

	function removeFromQueue(index) {
		downloadQueue.splice(index, 1);
		renderQueue();
	}

	function enqueueDownload(trackUrl) {
		if (downloadQueue.some((item) => item.url === trackUrl)) return;
		const panel = document.getElementById(PANEL_ID);
		if (panel.dataset.trackUrl === trackUrl) return;
		downloadQueue.push({
			url: trackUrl,
			label: trackLabelFromUrl(trackUrl),
		});
		renderQueue();
	}

	async function startNextFromQueue() {
		window.clearTimeout(autoCloseTimer);
		const next = downloadQueue.shift();
		renderQueue();
		if (await openDownload(next.url)) return;
		downloadQueue.unshift(next);
		renderQueue();
	}

	async function startQueuedAt(index) {
		const [item] = downloadQueue.splice(index, 1);
		if (isPanelBusy()) {
			downloadQueue.unshift(item);
			renderQueue();
			return;
		}
		renderQueue();
		if (await openDownload(item.url)) return;
		downloadQueue.splice(index, 0, item);
		renderQueue();
	}

	function renderQueue() {
		let el = document.getElementById(QUEUE_ID);
		if (downloadQueue.length === 0) {
			if (el) el.hidden = true;
			return;
		}

		if (!el) {
			el = document.createElement('div');
			el.id = QUEUE_ID;
			el.setAttribute('role', 'dialog');
			el.setAttribute('aria-label', 'sc-gate-dl download queue');
			el.innerHTML = `
				<div class="sc-gate-dl-toolbar">
					<span class="sc-gate-dl-queue-title">Queue</span>
					<button type="button" class="sc-gate-dl-close" aria-label="Clear queue" title="Clear queue">×</button>
				</div>
				<ul class="sc-gate-dl-queue-list"></ul>
			`;
			el.querySelector('.sc-gate-dl-close').addEventListener('click', () => {
				downloadQueue.length = 0;
				renderQueue();
			});
			document.documentElement.appendChild(el);
			applyGeom(
				el,
				loadGeom(QUEUE_GEOM_KEY) ?? { left: 12, top: 12, width: 280 },
			);
			enableDrag(el, QUEUE_GEOM_KEY);
		}

		el.querySelector('.sc-gate-dl-queue-title').textContent =
			`Queue (${downloadQueue.length})`;

		const list = el.querySelector('.sc-gate-dl-queue-list');
		list.replaceChildren();
		downloadQueue.forEach((item, index) => {
			const li = document.createElement('li');
			li.className = 'sc-gate-dl-queue-item';

			const labelBtn = document.createElement('button');
			labelBtn.type = 'button';
			labelBtn.className = 'sc-gate-dl-queue-label';
			labelBtn.title = item.url;
			labelBtn.textContent = item.label;
			labelBtn.addEventListener('click', () => startQueuedAt(index));

			const removeBtn = document.createElement('button');
			removeBtn.type = 'button';
			removeBtn.className = 'sc-gate-dl-queue-remove';
			removeBtn.setAttribute('aria-label', 'Remove from queue');
			removeBtn.title = 'Remove';
			removeBtn.textContent = '×';
			removeBtn.addEventListener('click', () => removeFromQueue(index));

			li.append(labelBtn, removeBtn);
			list.appendChild(li);
		});

		el.hidden = false;
		clampToViewport(el);
	}

	/** Starts the track or queues it. False when neither worked. */
	async function openDownload(trackUrl) {
		if (getAlwaysOpenTab()) {
			if (cachedWebuiBase()) {
				window.open(buildWebuiSrc(trackUrl), '_blank', 'noopener,noreferrer');
				return true;
			}
			// Keep the window handle (no noopener) so we can navigate after probing.
			const tab = window.open('about:blank', '_blank');
			if (!tab) {
				window.alert(
					'sc-gate-dl: popup blocked. Allow popups for SoundCloud or disable always-open-in-tab.',
				);
				return false;
			}
			try {
				await resolveWebuiBase();
				tab.location.href = buildWebuiSrc(trackUrl);
				return true;
			} catch (error) {
				tab.close();
				window.alert(error.message);
				return false;
			}
		}
		// The busy panel keeps its server, so there is nothing to probe yet.
		if (!isPanelBusy()) {
			try {
				await resolveWebuiBase();
			} catch (error) {
				window.alert(error.message);
				return false;
			}
		}
		if (isPanelBusy()) enqueueDownload(trackUrl);
		else openPanel(trackUrl);
		return true;
	}

	function finishCurrentAndAdvance() {
		if (downloadQueue.length > 0) void startNextFromQueue();
		else closePanel();
	}

	let autoCloseTimer = 0;

	function releaseRemotePointer() {
		const panel = document.getElementById(PANEL_ID);
		if (!panel || panel.hidden) return;
		const iframe = panel.querySelector('iframe');
		iframe.contentWindow.postMessage(
			{ source: 'sc-gate-dl-host', type: 'release-remote-pointer' },
			new URL(iframe.src).origin,
		);
	}

	window.addEventListener('pointerup', releaseRemotePointer, true);
	window.addEventListener('blur', releaseRemotePointer);

	window.addEventListener('message', (event) => {
		const data = event.data;
		if (data?.source !== 'sc-gate-dl') return;
		const panel = document.getElementById(PANEL_ID);
		const iframe = panel?.querySelector('iframe');
		if (!iframe || event.source !== iframe.contentWindow) return;
		if (event.origin !== new URL(iframe.src).origin) return;

		if (data.type === 'job') {
			panel.dataset.jobId = String(data.jobId);
			panel.dataset.busy = '1';
			return;
		}
		delete panel.dataset.jobId;
		// The finished file still waits for its tags or for saving.
		if (data.type === 'ready') return;
		delete panel.dataset.busy;

		if (data.type === 'file-download') {
			if (!getAutoClose()) return;
			window.clearTimeout(autoCloseTimer);
			autoCloseTimer = window.setTimeout(finishCurrentAndAdvance, 600);
		} else if (data.type === 'new-download') {
			if (downloadQueue.length > 0 || getAutoClose()) finishCurrentAndAdvance();
		}
	});

	function openPanel(trackUrl) {
		window.clearTimeout(autoCloseTimer);
		let panel = document.getElementById(PANEL_ID);
		if (!panel) {
			panel = document.createElement('div');
			panel.id = PANEL_ID;
			panel.hidden = true;
			panel.setAttribute('role', 'dialog');
			panel.setAttribute('aria-label', 'sc-gate-dl');
			const select = (choice) => `
						<label>
							<select class="${choice.control}" aria-label="${choice.title}" title="${choice.title}">
								${choice.options.map(([value, , label]) => `<option value="${value}">${label}</option>`).join('')}
							</select>
						</label>`;
			panel.innerHTML = `
				<div class="sc-gate-dl-toolbar">
					<span class="sc-gate-dl-title">${LOGO_ICON}<span class="sc-gate-dl-title-text">sc-gate-dl · <a class="sc-gate-dl-open-tab" href="#" target="_blank" rel="noopener">open in tab</a></span></span>
					<span class="sc-gate-dl-actions">
						<button type="button" class="sc-gate-dl-server" aria-label="Configure server" title="Configure server">
							<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19.14 12.94a7.8 7.8 0 0 0 .05-.94 7.8 7.8 0 0 0-.05-.94l2.03-1.58a.5.5 0 0 0 .12-.64l-1.92-3.32a.5.5 0 0 0-.61-.22l-2.39.96a7.3 7.3 0 0 0-1.62-.94L14.39 2.8a.5.5 0 0 0-.5-.42h-3.84a.5.5 0 0 0-.5.42l-.36 2.52a7.3 7.3 0 0 0-1.62.94L5.18 5.3a.5.5 0 0 0-.61.22L2.65 8.84a.5.5 0 0 0 .12.64l2.03 1.58a7.8 7.8 0 0 0-.05.94c0 .32.02.63.05.94l-2.03 1.58a.5.5 0 0 0-.12.64l1.92 3.32a.5.5 0 0 0 .61.22l2.39-.96c.5.39 1.04.7 1.62.94l.36 2.52a.5.5 0 0 0 .5.42h3.84a.5.5 0 0 0 .5-.42l.36-2.52a7.3 7.3 0 0 0 1.62-.94l2.39.96a.5.5 0 0 0 .61-.22l1.92-3.32a.5.5 0 0 0-.12-.64l-2.03-1.58ZM12 15.5A3.5 3.5 0 1 1 12 8a3.5 3.5 0 0 1 0 7.5Z"/></svg>
						</button>
						${select(BROWSER_MODE)}
						${select(OUTPUT_FORMAT)}
						<button type="button" class="sc-gate-dl-close" aria-label="Close" title="Close">×</button>
					</span>
				</div>
				<iframe title="sc-gate-dl" allow="clipboard-read; clipboard-write"></iframe>
			`;
			for (const choice of [BROWSER_MODE, OUTPUT_FORMAT]) {
				const control = panel.querySelector(`.${choice.control}`);
				control.value = getChoice(choice);
				control.addEventListener('change', () =>
					setChoice(choice, control.value),
				);
			}
			panel
				.querySelector('.sc-gate-dl-close')
				.addEventListener('click', closePanel);
			// The link still opens its tab; the panel's own job makes way for it.
			panel
				.querySelector('.sc-gate-dl-open-tab')
				.addEventListener('click', closePanel);
			panel
				.querySelector('.sc-gate-dl-server')
				.addEventListener('click', configureWebuiBase);
			// Only with the focus in the panel: elsewhere Escape belongs to
			// SoundCloud or to a dialog, and in a select it closes the list.
			panel.addEventListener('keydown', (e) => {
				if (e.key !== 'Escape' || e.defaultPrevented) return;
				if (!e.target.closest('select')) closePanel();
			});
			document.documentElement.appendChild(panel);
			const geom = loadGeom(PANEL_GEOM_KEY) ?? {
				left: window.innerWidth - 412,
				top: 72,
				width: 400,
				height: Math.max(window.innerHeight - 84, 360),
			};
			applyGeom(panel, geom);
			panel.style.height = `${geom.height}px`;
			enableDrag(panel, PANEL_GEOM_KEY);
			enableEdgeResize(panel);
		}

		loadTrackIntoPanel(panel, trackUrl);
		panel.hidden = false;
		clampToViewport(panel);
	}

	function bindClick(el, trackUrl) {
		el.addEventListener('click', (e) => {
			e.preventDefault();
			e.stopPropagation();
			const url = resolveTrackUrl(el) || trackUrl;
			if (!url) {
				window.alert(
					'sc-gate-dl: could not resolve a SoundCloud track URL here.',
				);
				return;
			}
			void openDownload(url);
		});
	}

	/** The button in its wrapper, with a tooltip like SoundCloud's own. */
	function makeControl(variant, wrapClass, btn, trackUrl) {
		const wrap = document.createElement('div');
		wrap.setAttribute(WRAP_ATTR, variant);
		wrap.className = wrapClass;
		btn.setAttribute(BUTTON_ATTR, variant);
		btn.setAttribute('aria-label', BUTTON_LABEL);
		bindClick(btn, trackUrl);

		const tip = document.createElement('div');
		tip.className = 'sc-gate-dl-tip';
		tip.setAttribute('popover', 'manual');
		tip.setAttribute('aria-hidden', 'true');
		tip.textContent = BUTTON_LABEL;
		const openTip = () => tip.togglePopover(true);
		wrap.addEventListener('pointerenter', openTip);
		wrap.addEventListener('focusin', openTip);
		// Out of the way of the panel, until the next hover.
		btn.addEventListener('click', () => tip.togglePopover(false));

		wrap.append(btn, tip);
		return wrap;
	}

	function makeClassicControl(trackUrl) {
		const btn = document.createElement('a');
		btn.href = '#';
		btn.className =
			'soundActions__purchaseLink sc-button sc-button-tertiary sc-button-responsive';
		btn.innerHTML = `<span class="sc-button-label"><div>${BUTTON_ICON}</div></span>`;
		return makeControl('classic', 'purchaseLink__container', btn, trackUrl);
	}

	function makeMuiControl(trackUrl, templateBtn) {
		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className =
			templateBtn?.className ||
			'MuiButtonBase-root MuiIconButton-root MuiIconButton-colorContrast MuiIconButton-sizeMedium';
		btn.innerHTML = BUTTON_ICON;
		return makeControl('mui', 'MuiBox-root mui-0', btn, trackUrl);
	}

	/**
	 * Classic: cart sits in a 40px `.purchaseLink__container` inside an anonymous
	 * wrapper under `.soundActions` (flex row). Insert AFTER that wrapper.
	 */
	function classicAnchorPoint(el) {
		const container = el.closest('.purchaseLink__container');
		if (!container) return el;
		const wrap = container.parentElement;
		return wrap.parentElement?.matches('.soundActions') ? wrap : container;
	}

	function injectClassic(el) {
		if (isOurNode(el)) return;
		if (isPlaylistOrAlbumContext(el)) return;
		// Playlist/album pages keep an empty purchase container in their
		// engagement row, outside any marked playlist context.
		const trackUrl = resolveTrackUrl(el);
		if (!trackUrl) return;
		// Insert as sibling AFTER the cart cluster inside .soundActions.
		// Do not append inside the cart wrapper — it is ~16px tall and clips the icon.
		const anchorPoint = classicAnchorPoint(el);
		if (alreadyInjectedNear(anchorPoint)) return;
		const actions =
			anchorPoint.closest('.soundActions') || anchorPoint.parentElement;
		actions.style.overflow = 'visible';
		actions.style.alignItems = 'center';
		anchorPoint.insertAdjacentElement('afterend', makeClassicControl(trackUrl));
	}

	function isMuiBuyAnchor(el) {
		if (isOurNode(el)) return false;
		// Classic purchase links already have a button; as MUI they would get a second one.
		if (
			el.closest(
				'.purchaseLink__container, .soundActions, .sound__soundActions',
			)
		) {
			return false;
		}
		if (el.classList.contains('soundActions__purchaseLink')) return false;
		const label = el.getAttribute('aria-label') || '';
		if (!/buy|store|purchase|free\s*download/i.test(label)) return false;
		return !!el.querySelector('button.MuiIconButton-root, svg');
	}

	function injectMui(buyAnchor) {
		if (!isMuiBuyAnchor(buyAnchor)) return;
		if (isPlaylistOrAlbumContext(buyAnchor)) return;
		if (alreadyInjectedNear(buyAnchor)) return;
		const trackUrl = resolveTrackUrl(buyAnchor);
		if (!trackUrl) return;
		const templateBtn = buyAnchor.querySelector('button.MuiIconButton-root');
		buyAnchor.insertAdjacentElement(
			'afterend',
			makeMuiControl(trackUrl, templateBtn),
		);
	}

	function injectMuiWithoutBuy(moreButton) {
		if (isOurNode(moreButton)) return;
		if (!isMuiTrackMoreButton(moreButton)) return;
		if (isPlaylistOrAlbumContext(moreButton)) return;
		if (alreadyInjectedNear(moreButton)) return;
		const trackUrl = pageTrackUrl();
		if (!trackUrl) return;
		moreButton.insertAdjacentElement(
			'beforebegin',
			makeMuiControl(trackUrl, moreButton),
		);
	}

	/**
	 * MUI listen-page overflow control. Prefer the stable id prefix — aria-labels
	 * are localized ("More actions" / "Mehr Aktionen", etc.).
	 * Comment ellipsis and related-track menus reuse the same id prefix and can
	 * sit inside the Track header section, so id-only matching is not enough.
	 */
	function isMuiTrackMoreButton(el) {
		if (!el.classList.contains('MuiIconButton-root')) return false;
		// Comments: variant=ghost + colorPrimary, inside ul[aria-label="Comments"].
		// Related tracks: sizeSmall, inside the track sidebar aside.
		if (el.getAttribute('variant') === 'ghost') return false;
		if (el.classList.contains('MuiIconButton-colorPrimary')) return false;
		if (el.classList.contains('MuiIconButton-sizeSmall')) return false;
		if (el.closest('ul[aria-label], aside')) return false;
		const id = el.id || '';
		if (id.startsWith('desktop-menu-button-')) return true;
		// Fallback if SC drops the id: last action with a menu popup.
		return (
			el.getAttribute('aria-haspopup') === 'true' &&
			!!el.closest('section[aria-label]') &&
			/track[- ]?header/i.test(
				el.closest('section[aria-label]')?.getAttribute('aria-label') || '',
			)
		);
	}

	function scan() {
		// Drop buttons that landed on playlist/album cards (e.g. before class
		// hydrated) or lost their track (SPA navigation to a playlist page).
		for (const wrap of document.querySelectorAll(`[${WRAP_ATTR}]`)) {
			if (isPlaylistOrAlbumContext(wrap) || !resolveTrackUrl(wrap)) {
				wrap.remove();
			}
		}

		for (const anchor of document.querySelectorAll(
			'a.soundActions__purchaseLink, a.sc-button-buy, a[target="_blank"][aria-label], a[aria-label="Buy This Track"]',
		)) {
			if (
				anchor.matches('.soundActions__purchaseLink, .sc-button-buy') ||
				/buy|store|purchase|free\s*download/i.test(anchor.ariaLabel)
			) {
				decorateStoreLink(anchor);
			}
		}

		// Classic layout: one control per container, or per link without one (rare)
		for (const el of document.querySelectorAll(
			'.purchaseLink__container, a.soundActions__purchaseLink, a.sc-button-buy',
		)) {
			injectClassic(el);
		}

		// MUI logged-in listen page only
		for (const el of document.querySelectorAll(
			'a[aria-label="Buy This Track"], a[target="_blank"][aria-label]',
		)) {
			injectMui(el);
		}
		// Tracks without a purchase link still have the action row's More button.
		// id prefix is language-stable; aria-labels are not.
		for (const el of document.querySelectorAll(
			'button[id^="desktop-menu-button-"].MuiIconButton-root, section[aria-label] button.MuiIconButton-root[aria-haspopup="true"]',
		)) {
			injectMuiWithoutBuy(el);
		}
	}

	scan();

	if (IS_TOP_LEVEL) {
		document.addEventListener(
			'click',
			(event) => {
				if (!isFeedPage() || !(event.target instanceof Element)) return;
				const playControl = event.target.closest(
					'button.playControl, button.sc-button-play, button.sc-button-pause, .soundTitle__playButton, .sound__coverArt .playButton',
				);
				const card = playControl?.closest(FEED_CARD_SELECTOR);
				const cardUrl = card ? trackUrlFromCard(playControl) : null;
				const outsidePlaybackSelection = Boolean(
					!card &&
						event.target.closest('.playControls, .playbackSoundBadge, .queue'),
				);
				feedPlaybackOriginUrl = updateFeedPlaybackOrigin(
					feedPlaybackOriginUrl,
					cardUrl,
					outsidePlaybackSelection,
				);
				if (card) {
					saveFeedCheckpointFromCard(card, cardUrl);
				}
			},
			true,
		);
	}

	let scanTimer = 0;
	function scheduleScan() {
		if (scanTimer) return;
		scanTimer = window.setTimeout(() => {
			scanTimer = 0;
			scan();
		}, 0);
	}

	const observer = new MutationObserver((mutations) => {
		let shouldScan = false;
		for (const m of mutations) {
			if (m.type === 'attributes') {
				shouldScan = true;
				break;
			}
			for (const node of m.addedNodes) {
				if (!(node instanceof Element)) continue;
				if (isOurNode(node)) continue;
				shouldScan = true;
				break;
			}
			if (shouldScan) break;
		}
		if (shouldScan) scheduleScan();
	});
	observer.observe(document.documentElement, {
		childList: true,
		subtree: true,
		attributes: true,
		attributeFilter: ['href'],
	});

	let lastHref = location.href;
	setInterval(() => {
		if (location.href !== lastHref) {
			lastHref = location.href;
			scan();
			if (!isFeedPage()) closeFeedNavigator();
		}
		if (IS_TOP_LEVEL) recordPlayingFeedTrack();
	}, 1000);

	if (IS_TOP_LEVEL) registerMenuCommands();
})();

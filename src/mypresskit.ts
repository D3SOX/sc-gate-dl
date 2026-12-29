import type { Page } from 'puppeteer-core';
import { GateDownloader } from './gateDownloader';
import {
	completeSpotifyAuthorization,
	findSpotifyAuthorizePage,
	missingSpotifyCookiesError,
} from './spotifyAuth';

type GateStep = {
	index: number;
	type: string;
};

type VerifyBody = {
	unlockState?: { unlocked?: boolean; remaining?: number[] };
	completedStepIndexes?: number[];
	downloadToken?: string | null;
};

export class MypresskitDownloader extends GateDownloader {
	async downloadAudio(url: string): Promise<string | null> {
		console.log('Navigating to MyPressKit gate...');
		this.emitProgress('handling_gates', 'Navigating to MyPressKit gate...', 25);

		const page = await this.browser.newPage();
		try {
			await page.setViewport({ width: 1920, height: 1080 });
			// parseGate waits for the gate to render, which says more than
			// network idle and never waits on the audio preview or analytics.
			await page.goto(url, {
				waitUntil: 'domcontentloaded',
				timeout: 60_000,
			});
			const gate = await this.parseGate(page);
			if (gate.availability && gate.availability !== 'available') {
				throw new Error(
					`MyPressKit gate is ${gate.availability} and does not offer the download right now.`,
				);
			}
			if (!gate.id) {
				throw new Error('MyPressKit: could not determine gate id from page.');
			}
			const id = gate.id;
			console.log(
				`MyPressKit gate ${id} (${gate.handle ?? 'unknown'}) — ${gate.steps.length} steps`,
			);
			const download = (token: string) =>
				this.downloadWithToken(page, id, token, url);

			const stepsByIndex = new Map(gate.steps.map((s) => [s.index, s]));
			for (let round = 0; round < 12; round++) {
				const { unlockState, downloadToken } = await this.readVerify(page, id);
				const remaining = unlockState?.remaining ?? [];
				const stepIndex = remaining[0];
				if (
					downloadToken &&
					(unlockState?.unlocked || stepIndex === undefined)
				) {
					return await download(downloadToken);
				}
				if (stepIndex === undefined) break;
				const step = stepsByIndex.get(stepIndex);
				if (!step) {
					throw new Error(`MyPressKit step ${stepIndex} is not on the page.`);
				}
				console.log(
					`MyPressKit remaining=${JSON.stringify(remaining)} → step ${step.index} (${step.type})`,
				);
				this.emitProgress(
					'handling_gates',
					`MyPressKit: ${step.type}...`,
					35 + Math.min(40, round * 5),
					{
						currentGate: step.type.startsWith('soundcloud-')
							? 'sc'
							: step.type.startsWith('spotify-')
								? 'sp'
								: 'social',
					},
				);

				await this.runStep(page, id, step);
				await this.waitForStepDone(page, id, step.index);
			}

			const finalVerify = await this.readVerify(page, id);
			if (finalVerify.downloadToken) {
				return await download(finalVerify.downloadToken);
			}
			throw new Error(
				'MyPressKit download never unlocked after completing gate steps.',
			);
		} finally {
			if (!page.isClosed()) {
				await page.close().catch(() => {});
			}
		}
	}

	private async parseGate(page: Page): Promise<{
		id: string | null;
		handle: string | null;
		availability: string | null;
		steps: GateStep[];
	}> {
		await page
			.waitForFunction(
				() =>
					!!document.querySelector('audio[src*="/api/download-gates/"]') ||
					Array.from(document.querySelectorAll('button')).some((b) =>
						/follow on soundcloud|repost track|like track|comment on track|complete all steps/i.test(
							(b.textContent || '').trim(),
						),
					),
				{ timeout: 30_000 },
			)
			.catch(() => {});

		return page.evaluate(() => {
			const html = document.documentElement.innerHTML;
			// The page data is JSON inside strings that these scripts hand to Next.js.
			const flight = Array.from(document.scripts, ({ textContent }) => {
				const args = textContent?.match(/__next_f\.push\((.*)\)/s)?.[1];
				try {
					return JSON.parse(args ?? '')[1];
				} catch {
					return '';
				}
			}).join('');
			const data = `${flight}\n${html}`;
			const handle = location.pathname.match(/\/gate\/([^/?#]+)/)?.[1] ?? null;
			const fromAudio = document
				.querySelector('audio[src*="/api/download-gates/"]')
				?.getAttribute('src')
				?.match(/\/api\/download-gates\/(\d+)\//)?.[1];
			const fromHtml = html.match(/\/api\/download-gates\/(\d+)\//)?.[1];
			const fromJson = data.match(/"id":(\d+),"handle":"[^"]+","title":/)?.[1];
			const id = fromAudio || fromHtml || fromJson || null;
			// `availability.state`: available, paused, expired or full.
			const availability =
				data.match(/"availability":\{"state":"([a-z-]+)/)?.[1] ?? null;

			/** The JSON array at `start`, whose strings may contain brackets too. */
			const arrayAt = (start: number): GateStep[] => {
				let end = start;
				while (true) {
					end = data.indexOf(']', end) + 1;
					if (end === 0) return [];
					try {
						return JSON.parse(data.slice(start, end));
					} catch {
						// That bracket was not the last one.
					}
				}
			};
			let steps: GateStep[] = [];
			for (const { index, 0: match } of data.matchAll(/"gateSteps":(?=\[)/g)) {
				steps = arrayAt(index + match.length);
				if (steps.length > 0) break;
			}

			return { id, handle, availability, steps };
		});
	}

	private async readVerify(page: Page, gateId: string): Promise<VerifyBody> {
		const result = await page.evaluate(async (id) => {
			const res = await fetch(
				`/api/download-gates/${encodeURIComponent(id)}/verify-step`,
				{ credentials: 'include', signal: AbortSignal.timeout(15_000) },
			);
			if (!res.ok) {
				return { ok: false as const, status: res.status };
			}
			return { ok: true as const, body: (await res.json()) as VerifyBody };
		}, gateId);
		if (!result.ok) {
			throw new Error(`MyPressKit verify-step failed (${result.status})`);
		}
		return result.body;
	}

	private async runStep(page: Page, gateId: string, step: GateStep) {
		if (step.type === 'email-capture') {
			await this.submitEmail(page, gateId, step.index);
			return;
		}

		if (step.type.startsWith('soundcloud-')) {
			await this.runOauthStep(page, gateId, step);
			return;
		}

		if (step.type.startsWith('spotify-')) {
			// The gate UI posts track-step for Spotify steps like for any other
			// social link (it only opens OAuth for SoundCloud). The server also has
			// a Spotify OAuth flow that really follows / saves; use it when the
			// honor-system click doesn't count.
			const tracked = await this.postStep(page, gateId, 'track-step', {
				stepIndex: step.index,
			});
			if (tracked.ok && (await this.isStepDone(page, gateId, step.index))) {
				return;
			}
			console.log(
				`MyPressKit track-step for ${step.type} not accepted (${tracked.status}) — using Spotify OAuth`,
			);
			await this.runSpotifyOauthStep(page, gateId, step);
			return;
		}

		// Honor-system steps (instagram-follow, facebook-follow, tiktok-follow,
		// twitter-follow, youtube-subscribe, youtube-like): the gate UI opens the
		// target link and records the click via track-step.
		const tracked = await this.postStep(page, gateId, 'track-step', {
			stepIndex: step.index,
		});
		if (!tracked.ok) {
			throw new Error(
				`MyPressKit rejected ${step.type} step ${step.index} (${tracked.status}).`,
			);
		}
	}

	/** Reports a step to the gate the way its page does. */
	private async postStep(
		page: Page,
		gateId: string,
		route: 'track-step' | 'email',
		body: { stepIndex: number; email?: string },
	): Promise<{ ok: boolean; status: number }> {
		return page.evaluate(
			async (id, route, body) => {
				const res = await fetch(
					`/api/download-gates/${encodeURIComponent(id)}/${route}`,
					{
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						credentials: 'include',
						body: JSON.stringify(body),
						signal: AbortSignal.timeout(15_000),
					},
				);
				return { ok: res.ok, status: res.status };
			},
			gateId,
			route,
			body,
		);
	}

	private async isStepDone(page: Page, gateId: string, stepIndex: number) {
		const verify = await this.readVerify(page, gateId);
		return (
			!!verify.unlockState?.unlocked ||
			(verify.completedStepIndexes ?? []).includes(stepIndex) ||
			!(verify.unlockState?.remaining ?? []).includes(stepIndex)
		);
	}

	/**
	 * Same popup the gate's own OAuth handler opens
	 * (`/api/download-gates/oauth/spotify/start`, scopes user-follow-modify and
	 * user-library-modify); its callback completes the step server-side.
	 */
	private async runSpotifyOauthStep(
		page: Page,
		gateId: string,
		step: GateStep,
	) {
		if (!this.hasSpotifyCookies) {
			throw missingSpotifyCookiesError('MyPressKit');
		}
		await page.evaluate(
			(id, index) => {
				const params = new URLSearchParams({
					gate: id,
					step: String(index),
					popup: '1',
				});
				window.open(
					`/api/download-gates/oauth/spotify/start?${params}`,
					'mpk-gate-oauth',
					'width=520,height=720',
				);
			},
			gateId,
			step.index,
		);

		// An already authorized app redirects straight back to the callback, so
		// the consent page may never show up.
		const deadline = Date.now() + 20_000;
		while (Date.now() < deadline) {
			if (await findSpotifyAuthorizePage(this.browser)) {
				const result = await completeSpotifyAuthorization(
					this.browser,
					this.signal,
				);
				console.log(`MyPressKit: Spotify authorization ${result}`);
				return;
			}
			if (await this.isStepDone(page, gateId, step.index)) return;
			await this.wait(500);
		}
		throw new Error(
			`MyPressKit Spotify authorization for ${step.type} never opened.`,
		);
	}

	private async submitEmail(page: Page, gateId: string, stepIndex: number) {
		const email = this.config.email?.trim();
		if (!email) {
			throw new Error(
				'This MyPressKit gate requires an email. Set GATE_EMAIL in your .env file.',
			);
		}
		const posted = await this.postStep(page, gateId, 'email', {
			email,
			stepIndex,
		});
		// The gate may refuse an address it already has and still count the step.
		if (!posted.ok && !(await this.isStepDone(page, gateId, stepIndex))) {
			throw new Error(`MyPressKit rejected the email (${posted.status}).`);
		}
	}

	private async runOauthStep(page: Page, gateId: string, step: GateStep) {
		const comment = this.config.comment.trim();
		if (step.type === 'soundcloud-comment' && comment.length < 2) {
			throw new Error(
				'This MyPressKit gate requires SC_COMMENT (at least 2 characters).',
			);
		}

		// Always the per-step start URL the gate's own step buttons open
		// (`ee()` in the gate bundle). Gates with combineSoundCloudSteps only show
		// one combined button (`combo=1`), which did not complete the steps live.
		await page.evaluate(
			(stepIndex, stepType, text, id) => {
				const params = new URLSearchParams({
					gate: id,
					step: String(stepIndex),
					popup: '1',
				});
				if (stepType === 'soundcloud-comment') params.set('comment', text);
				window.open(
					`/api/download-gates/oauth/soundcloud/start?${params}`,
					`mpk-gate-oauth-${stepIndex}`,
					'width=520,height=720',
				);
			},
			step.index,
			step.type,
			comment,
			gateId,
		);
		console.log(`MyPressKit OAuth open for step ${step.index} (${step.type})`);

		await this.approveSoundcloudOauth('MyPressKit', () =>
			this.isStepDone(page, gateId, step.index),
		);
	}

	private async waitForStepDone(page: Page, gateId: string, stepIndex: number) {
		const deadline = Date.now() + 90_000;
		while (Date.now() < deadline) {
			if (await this.isStepDone(page, gateId, stepIndex)) {
				console.log(`MyPressKit step ${stepIndex} complete`);
				return;
			}
			await this.wait(1000);
		}
		throw new Error(
			`MyPressKit timed out waiting for step ${stepIndex} to complete.`,
		);
	}

	private async downloadWithToken(
		page: Page,
		gateId: string,
		token: string,
		referer: string,
	): Promise<string> {
		this.emitProgress('handling_gates', 'Preparing MyPressKit download...', 75);
		const downloadUrl = `https://www.mypresskit.info/api/download-gates/${encodeURIComponent(gateId)}/download?token=${encodeURIComponent(token)}`;
		const cookies = await page.cookies(downloadUrl);
		return this.downloadFile(downloadUrl, {
			cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
			referer,
			headerTimeoutMs: 120_000,
		});
	}
}

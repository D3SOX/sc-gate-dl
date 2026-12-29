import { afterEach, mock } from 'bun:test';

// Tests must not depend on the developer's .env, whose logins would reach the
// real services, or open the real Firefox for sign-ins. Live tests need both.
if (!process.env.LIVE_TESTS) {
	for (const key of Object.keys(process.env)) {
		if (
			/^(?:MANAGED_)?SC_|^GATE_|_HANDLE$|^(?:CLOAKBROWSER_PROXY|PROXY_URL)$/.test(
				key,
			)
		) {
			delete process.env[key];
		}
	}
	process.env.SC_GATE_DL_FIREFOX = 'off';
}

afterEach(() => {
	mock.restore();
});

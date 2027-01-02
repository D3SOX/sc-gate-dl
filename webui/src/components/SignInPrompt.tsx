import { LogIn } from 'lucide-react';
import type { LoginProvider, SoundcloudLoginState } from '../../../src/types';

/** Asks for the SoundCloud account that searches and gates need. */
export function SignInPrompt({
	loginState,
	signingIn,
	onSignIn,
}: {
	loginState: SoundcloudLoginState | null;
	signingIn: LoginProvider | null;
	onSignIn: () => void;
}) {
	// A login that could not be checked may still work.
	if (loginState !== 'missing' && loginState !== 'invalid') return null;
	return (
		<section className="sign-in-prompt" aria-labelledby="sign-in-prompt-title">
			<div>
				<h2 id="sign-in-prompt-title" className="sign-in-prompt-title">
					{loginState === 'missing'
						? 'Sign in to SoundCloud'
						: 'Sign in to SoundCloud again'}
				</h2>
				<p className="step-text">
					{loginState === 'missing'
						? 'Searches and downloads need an account.'
						: 'The login no longer works, so searches and downloads fail.'}{' '}
					Use a throwaway one, because gates follow, like, comment and repost
					with it.
				</p>
			</div>
			<button
				type="button"
				className="btn-primary btn-small"
				disabled={signingIn !== null}
				onClick={onSignIn}
			>
				<LogIn />
				{signingIn === 'soundcloud' ? 'Signing in…' : 'Sign in'}
			</button>
		</section>
	);
}

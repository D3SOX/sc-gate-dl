import { LogIn, LogOut, Save } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import type {
	LoginProvider,
	Logins,
	SettingField,
	SettingValue,
} from '../../../src/types';
import { API_BASE, errorMessage, readAnswer } from './apiBase';
import {
	draftFromValues,
	LOGIN_NAMES,
	loginView,
	type SettingDraft,
	settingChanges,
} from './serverTools';
import { ToolDialog } from './ToolDialog';

const GROUPS: { id: SettingField['group']; title: string; hint?: string }[] = [
	{ id: 'gate', title: 'Gate details' },
	{
		id: 'handles',
		title: 'Social handles',
		hint: 'For gates that ask for your account on another site.',
	},
	{ id: 'audio', title: 'Audio' },
	{ id: 'network', title: 'Network and browser' },
	{ id: 'history', title: 'History' },
];

const PROVIDERS: { id: LoginProvider; hint: string }[] = [
	{
		id: 'soundcloud',
		hint: 'Track lookups, search, and the follows, likes and reposts gates ask for. Use a throwaway account.',
	},
	{
		id: 'feed',
		hint: 'Your own account, for its feed here and in clients such as Nevumi. Only read, never used for gates.',
	},
	{
		id: 'spotify',
		hint: 'Gates that ask you to follow or save on Spotify.',
	},
];

type SettingsDialogProps = {
	open: boolean;
	onClose: () => void;
	/** Starts a sign-in on the server; the dialog closes for the browser view. */
	onSignIn: (provider: LoginProvider) => void;
	/** The user's own account left the server, and its feed with it. */
	onSignedOut: () => void;
	/** The sign-in that is open, so its button can say so. */
	signingIn: LoginProvider | null;
};

export function SettingsDialog({
	open,
	onClose,
	onSignIn,
	onSignedOut,
	signingIn,
}: SettingsDialogProps) {
	const [fields, setFields] = useState<SettingField[] | null>(null);
	const [values, setValues] = useState<SettingValue[]>([]);
	const [draft, setDraft] = useState<SettingDraft>({});
	const [logins, setLogins] = useState<Logins | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [signingOut, setSigningOut] = useState(false);

	const latestLoginCheck = useRef(0);
	const loadLogins = useCallback(async () => {
		const check = ++latestLoginCheck.current;
		const response = await fetch(`${API_BASE}/api/logins`).catch(() => null);
		const data = response?.ok
			? ((await response.json().catch(() => null)) as Logins | null)
			: null;
		// An older check may still show an account that signed out since.
		if (data && check === latestLoginCheck.current) setLogins(data);
	}, []);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setLoadError(null);
		setLogins(null);
		// Load before editing, so the response never overwrites what was typed.
		setFields(null);
		void (async () => {
			try {
				const data = await readAnswer<{
					fields: SettingField[];
					values: SettingValue[];
				}>(
					await fetch(`${API_BASE}/api/settings`),
					'The server could not load them.',
				);
				if (cancelled) return;
				setFields(data.fields);
				setValues(data.values);
				setDraft(draftFromValues(data.values));
			} catch (error) {
				if (!cancelled) setLoadError(errorMessage(error));
			}
		})();
		// The SoundCloud check asks SoundCloud, so it comes in on its own.
		void loadLogins();
		return () => {
			cancelled = true;
			latestLoginCheck.current++;
		};
	}, [open, loadLogins]);

	const signOut = async (provider: LoginProvider) => {
		setSigningOut(true);
		try {
			await readAnswer(
				await fetch(`${API_BASE}/api/logins/${provider}`, {
					method: 'DELETE',
				}),
				'Check the server log.',
			);
			setLogins(
				(current) =>
					current && { ...current, feed: 'missing', feedAccount: null },
			);
			void loadLogins();
			onSignedOut();
			toast.success(`Signed out of ${LOGIN_NAMES[provider]}`);
		} catch (error) {
			toast.error(`Could not sign out of ${LOGIN_NAMES[provider]}`, {
				description: errorMessage(error),
			});
		} finally {
			setSigningOut(false);
		}
	};

	const changes = fields ? settingChanges(fields, values, draft) : {};
	const changed = Object.keys(changes).length > 0;

	const save = async (event: React.FormEvent) => {
		event.preventDefault();
		if (!changed) return;
		setSaving(true);
		try {
			const data = await readAnswer<{ values: SettingValue[] }>(
				await fetch(`${API_BASE}/api/settings`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(changes),
				}),
				'The server could not save them.',
			);
			setValues(data.values);
			setDraft(draftFromValues(data.values));
			toast.success('Settings saved', {
				description: 'The next download uses them.',
			});
		} catch (error) {
			toast.error('Settings not saved', {
				description: errorMessage(error),
			});
		} finally {
			setSaving(false);
		}
	};

	const setValue = (key: string, value: string | boolean | null) =>
		setDraft((current) => ({ ...current, [key]: value }));

	return (
		<ToolDialog
			open={open}
			title="Settings"
			onClose={onClose}
			footer={
				fields ? (
					<>
						<p className="tool-dialog-footer-note">
							Saved to the server’s .env file.
						</p>
						<button
							type="submit"
							form="settings-form"
							className="btn-primary btn-small"
							disabled={!changed || saving}
						>
							{saving ? (
								<span className="spinner" aria-hidden="true" />
							) : (
								<Save />
							)}
							Save
						</button>
					</>
				) : null
			}
		>
			<section className="tool-section" aria-labelledby="settings-accounts">
				<h3 id="settings-accounts" className="tool-section-title">
					Accounts
				</h3>
				<ul className="account-list">
					{PROVIDERS.map(({ id, hint }) => {
						const state = logins ? loginView(logins[id]) : null;
						const account = id === 'feed' ? logins?.feedAccount : null;
						const busy =
							signingOut || signingIn !== null || logins?.signingIn != null;
						return (
							<li key={id} className="account">
								<span className="account-info">
									<span className="account-name">{LOGIN_NAMES[id]}</span>
									<span
										className={`account-state${state ? (state.ok ? ' is-ok' : ' is-bad') : ''}`}
									>
										{signingIn === id || logins?.signingIn === id
											? 'Signing in…'
											: (state?.label ?? 'Checking…')}
										{state?.ok && account ? ` as ${account}` : ''}
									</span>
									<span className="field-hint">{hint}</span>
								</span>
								<span className="account-actions">
									<button
										type="button"
										className="btn-secondary btn-small"
										disabled={busy || !logins}
										onClick={() => onSignIn(id)}
									>
										<LogIn />
										{state?.ok ? 'Sign in again' : 'Sign in'}
									</button>
									{id === 'feed' && logins && logins.feed !== 'missing' ? (
										<button
											type="button"
											className="btn-secondary btn-small"
											disabled={busy}
											onClick={() => void signOut(id)}
										>
											<LogOut />
											Sign out
										</button>
									) : null}
								</span>
							</li>
						);
					})}
				</ul>
				<p className="field-hint">
					Opens a browser on the server; sign in there through the remote
					browser view.
					{logins?.warning ? ` ${logins.warning}` : ''}
				</p>
			</section>

			{loadError ? (
				<p className="step-text" role="alert">
					Could not load the settings: {loadError}
				</p>
			) : !fields ? (
				<p className="step-text">Loading…</p>
			) : (
				<form id="settings-form" className="tool-groups" onSubmit={save}>
					{GROUPS.map((group) => {
						const groupFields = fields.filter(
							(field) => field.group === group.id,
						);
						if (groupFields.length === 0) return null;
						return (
							<fieldset key={group.id} className="tool-section">
								<legend className="tool-section-title">{group.title}</legend>
								{group.hint ? <p className="field-hint">{group.hint}</p> : null}
								{groupFields.map((field) => (
									<SettingInput
										key={field.key}
										field={field}
										saved={values.find((value) => value.key === field.key)}
										value={draft[field.key] ?? null}
										disabled={saving}
										onChange={(value) => setValue(field.key, value)}
									/>
								))}
							</fieldset>
						);
					})}
				</form>
			)}
		</ToolDialog>
	);
}

function SettingInput({
	field,
	saved,
	value,
	disabled,
	onChange,
}: {
	field: SettingField;
	saved: SettingValue | undefined;
	value: string | boolean | null;
	disabled: boolean;
	onChange: (value: string | boolean | null) => void;
}) {
	const id = `setting-${field.key}`;
	if (field.kind === 'switch') {
		return (
			<label className="checkbox-row" htmlFor={id}>
				<input
					id={id}
					type="checkbox"
					checked={value === true}
					disabled={disabled}
					onChange={(event) => onChange(event.target.checked)}
				/>
				<span>
					{field.label}
					{field.hint ? (
						<span className="checkbox-hint">{field.hint}</span>
					) : null}
				</span>
			</label>
		);
	}
	if (field.kind === 'proxy') {
		const removing = value === '';
		return (
			<div className="field">
				<label htmlFor={id}>{field.label}</label>
				<div className="secret-row">
					<input
						id={id}
						type="text"
						autoComplete="off"
						spellCheck={false}
						value={typeof value === 'string' ? value : ''}
						placeholder={
							removing
								? 'Removed when you save'
								: saved?.set
									? 'Saved; type a new one to replace it'
									: field.placeholder
						}
						disabled={disabled}
						onChange={(event) => onChange(event.target.value || null)}
					/>
					{saved?.set ? (
						<button
							type="button"
							className="btn-text"
							disabled={disabled}
							onClick={() => onChange(removing ? null : '')}
						>
							{removing ? 'Keep' : 'Remove'}
						</button>
					) : null}
				</div>
				{field.hint ? <p className="field-hint">{field.hint}</p> : null}
			</div>
		);
	}
	return (
		<div className="field">
			<label htmlFor={id}>{field.label}</label>
			<input
				id={id}
				type={field.kind === 'email' ? 'email' : 'text'}
				inputMode={field.kind === 'bitrate' ? 'numeric' : undefined}
				autoComplete="off"
				value={typeof value === 'string' ? value : ''}
				placeholder={field.placeholder}
				required={field.required}
				minLength={field.required ? 2 : undefined}
				disabled={disabled}
				onChange={(event) => onChange(event.target.value)}
			/>
			{field.hint ? <p className="field-hint">{field.hint}</p> : null}
		</div>
	);
}

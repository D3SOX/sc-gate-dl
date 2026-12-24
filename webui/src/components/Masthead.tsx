import {
	BrushCleaning,
	Ellipsis,
	History,
	LogIn,
	Settings,
} from 'lucide-react';
import { useRef } from 'react';

/** The page's name, and the menu with the server's tools. */
export function Masthead({
	onHistory,
	onSettings,
	onInitializeLogins,
	onCleanup,
}: {
	onHistory: () => void;
	onSettings: () => void;
	onInitializeLogins: () => void;
	onCleanup: () => void;
}) {
	const serverMenuRef = useRef<HTMLDivElement>(null);
	const closeServerMenu = () => serverMenuRef.current?.hidePopover();
	return (
		<header className="masthead">
			<div className="masthead-text">
				<p className="masthead-name">
					<img
						className="masthead-logo"
						src="/favicon.svg"
						alt=""
						width={24}
						height={24}
					/>
					sc-gate-dl
				</p>
				<p className="masthead-tagline">
					Unlocks gated SoundCloud downloads and tags them.
				</p>
			</div>
			<button
				type="button"
				className="btn-icon masthead-menu-button"
				popoverTarget="server-menu"
				aria-label="Server tools"
				title="Server tools"
			>
				<Ellipsis size={20} />
			</button>
			<div id="server-menu" ref={serverMenuRef} popover="auto" className="menu">
				<button
					type="button"
					className="menu-item"
					onClick={() => {
						closeServerMenu();
						onHistory();
					}}
				>
					<History />
					History
					<span className="menu-hint">
						Finished, failed and cancelled downloads.
					</span>
				</button>
				<button
					type="button"
					className="menu-item"
					onClick={() => {
						closeServerMenu();
						onSettings();
					}}
				>
					<Settings />
					Settings
					<span className="menu-hint">
						Accounts, gate details, bitrate and proxies.
					</span>
				</button>
				<button
					type="button"
					className="menu-item"
					onClick={() => {
						closeServerMenu();
						onInitializeLogins();
					}}
				>
					<LogIn />
					Initialize logins
					<span className="menu-hint">
						Sign in to SoundCloud and Spotify on the server.
					</span>
				</button>
				<button
					type="button"
					className="menu-item"
					onClick={() => {
						closeServerMenu();
						onCleanup();
					}}
				>
					<BrushCleaning />
					Clean up SoundCloud
					<span className="menu-hint">
						Undo the follows, likes, comments and reposts the gates left.
					</span>
				</button>
			</div>
		</header>
	);
}

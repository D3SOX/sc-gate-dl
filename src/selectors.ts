// Hypeddit gate fetching
export const DOWNLOAD_PROCESS_BUTTON = '#downloadProcess';
export const ALL_STEPS_CONTAINER = '#all_steps';
export const ALL_STEPS_CHILD_DIVS = `${ALL_STEPS_CONTAINER} > div`;

// Email gate
export const EMAIL_NAME_INPUT = '#email_name';
export const EMAIL_ADDRESS_INPUT = '#email_address';
export const EMAIL_NEXT_BUTTON = '#email_to_downloads_next';

// SoundCloud's OAuth consent page
export const SC_SUBMIT_APPROVAL_BUTTON =
	'button#submit_approval, button[name="accept"]';

// Facebook gate
export const FB_NEXT_BUTTON = '#fbCarouselSocialSection';

// Spotify gate
export const SP_OPT_OUT_OPTION = '#optInSectionSpotify a.optOutOption';
export const SP_LOGIN_BUTTON = '#login_to_sp';
export const SP_AUTH_ACCEPT_BUTTON = '[data-testid="auth-accept"]';

// Download gate
export const DW_DOWNLOAD_BUTTON = '#gateDownloadButton';

// Droploud gate (v2 "dltg" layout; droploud_follow/disclaimer still render legacy dtr-* panes)
export const DROPLOUD_COOKIE_BUTTONS = '.dw-cookie-card button';
export const DROPLOUD_STAGE = '.dltg-stage';
export const DROPLOUD_STAGE_VISIBLE = '.dltg-stage.is-vis';
export const DROPLOUD_PANE_TITLE = '.ds-gate-card .ds-gate-t';
export const DROPLOUD_PANE_BUTTONS = '.ds-gate-card button';
export const DROPLOUD_PRIMARY_BUTTON = '.ds-gate-card button.ds-gate-wide';
export const DROPLOUD_EMAIL_INPUT = '.ds-gate-card #dltg-email';
export const DROPLOUD_EMAIL_CONSENT =
	'.ds-gate-card input[type="checkbox"][name="consent"]';
export const DROPLOUD_EMAIL_SUBMIT = '.ds-gate-card form button[type="submit"]';
export const DROPLOUD_EMAIL_ERROR = '#dltg-email-e';
export const DROPLOUD_HONOR_ROW =
	'.ds-gate-card .ds-honor-list > .ds-honor-row';
export const DROPLOUD_HONOR_ROW_PENDING = `${DROPLOUD_HONOR_ROW}:not(.is-open, .is-done, [data-honor-skipped])`;
export const DROPLOUD_HONOR_OPEN = '.ds-honor-act button.ds-btn';
export const DROPLOUD_HONOR_DONE = '.ds-gate-card button[data-honor-go]';
export const DROPLOUD_SC_CONNECT =
	'.ds-gate-card .dltg-sc-start button.ds-sc-btn';
export const DROPLOUD_SC_COMMENT_INPUT = '.ds-gate-card #dltg-sc-comment';
export const DROPLOUD_SC_ROWS = '.ds-gate-card .dltg-sc-rows';
export const DROPLOUD_DLFOLLOW_WRAP = '.ds-gate-card .dtr-dlfollow-wrap';
export const DROPLOUD_DLFOLLOW_SKIP = '.ds-gate-card button.dtr-dlfollow-skip';
export const DROPLOUD_DISCLAIMER_CHECK =
	'.ds-gate-card .dtr-social-wrap input[type="checkbox"]';

// GateRush gate: every step is a row in #stepStage, the open one "current".
export const GATERUSH_STEP = '#stepStage .step-row[data-state="current"]';
export const GATERUSH_NAME_INPUT = `${GATERUSH_STEP} #nameInput`;
export const GATERUSH_EMAIL_INPUT = `${GATERUSH_STEP} #emailInput`;
export const GATERUSH_EMAIL_SUBMIT = `${GATERUSH_STEP}:has(#emailInput) [data-go]`;
export const GATERUSH_COMMENT_INPUT = `${GATERUSH_STEP} #commentInput`;
export const GATERUSH_SC_CONNECT = `${GATERUSH_STEP} .btn-soundcloud[data-go]`;
export const GATERUSH_IG_ACCOUNT_BUTTON = `${GATERUSH_STEP} :is(.list-btn.svc-instagram, .btn-instagram[data-open])`;
export const GATERUSH_SKIP_BUTTON = `${GATERUSH_STEP} [data-skip]`;
export const GATERUSH_DOWNLOAD_BUTTON = '#download';

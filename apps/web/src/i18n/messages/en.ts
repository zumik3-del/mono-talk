/**
 * English message dictionary. It is the source of the MessageKey union, so a
 * new key here is a compile error in every other locale until translated.
 *
 * UI strings live in this folder only - no i18n library.
 */
export const enMessages = {
  appName: "Mono Talk",
  tagline: "Push-to-talk voice for group rides",
  languageLabel: "Language",
  switchTo: "Switch language to {language}",
  pttLabel: "Push to talk",
  pttHint: "Voice is not wired up yet - this is the skeleton build.",
  healthTitle: "API status",
  healthLoading: "Checking the API...",
  healthError: "API is unreachable",
  healthRetry: "Retry",
  healthStatus: "Status",
  healthVersion: "Version",
  healthUptime: "Uptime",
  uptimeSeconds: "{seconds} s",
  uptimeWithMinutes: "{minutes} min {seconds} s",
  footerNote: "Skeleton build: rooms and audio are still to come.",

  signedInAs: "Signed in as {email}",
  logout: "Log out",
  navAdmin: "Admin",
  navHome: "Home",
  loadingSession: "Checking your session...",
  sessionError: "Could not check the session.",
  retry: "Retry",

  loginTitle: "Sign in",
  loginSubtitle: "Mono Talk is limited to riders on the allowlist.",
  loginButton: "Continue with Google",
  loginHint: "Use the Google account whose email the admin added.",
  loginExpired: "Your session ended. Sign in again.",
  loginError_access_denied: "Sign-in was cancelled.",
  loginError_state_mismatch: "The sign-in attempt expired. Try again.",
  loginError_email_unverified: "Your Google email is not verified.",
  loginError_not_allowed: "This email is not on the allowlist.",
  loginError_upstream_error: "Google sign-in is unavailable right now.",

  noAccessTitle: "No access",
  noAccessBody: "This Google account is not allowed to use Mono Talk.",
  noAccessHint: "Ask the admin to add your email, then sign in again.",
  backToLogin: "Back to sign in",

  forbiddenTitle: "Not allowed",
  forbiddenBody: "This page is only available to the admin.",
  backHome: "Back to rooms",

  adminTitle: "Admin",
  adminSubtitle: "Manage who can join Mono Talk.",
  adminAllowlistTitle: "Allowed emails",
  adminAddEmailLabel: "Email",
  adminAddEmailPlaceholder: "rider@example.com",
  adminAddButton: "Add email",
  adminRemove: "Remove",
  adminSourceBootstrap: "bootstrap",
  adminSourceAdmin: "admin",
  adminAddedBy: "Added by {name}",
  adminAddedBySystem: "Added at boot",
  adminNoAllowlist: "The allowlist is empty.",
  adminUsersTitle: "Users",
  adminUserName: "Name",
  adminUserLastLogin: "Last login",
  adminUserSessions: "Sessions",
  adminUserAdminBadge: "admin",
  adminRevoke: "Revoke",
  adminNever: "never",
  adminCannotRemoveAdmin: "The ADMIN_EMAIL address cannot be removed here.",
  adminLoadError: "Could not load admin data.",
  adminActionError: "The action failed. Try again.",
  adminEmptyUsers: "Nobody has signed in yet.",

  "errors.VALIDATION_FAILED": "Check the entered values.",
  "errors.UNAUTHENTICATED": "Sign in to continue.",
  "errors.NOT_ALLOWED": "This email is not on the allowlist.",
  "errors.CSRF_ORIGIN_MISMATCH": "The request was blocked for security reasons.",
  "errors.FORBIDDEN": "You are not allowed to do that.",
  "errors.NOT_FOUND": "Not found.",
  "errors.CONFLICT": "That item already exists.",
  "errors.ROOM_FULL": "The room is full.",
  "errors.ROOM_CLOSED": "The room is closed.",
  "errors.RATE_LIMITED": "Too many requests. Wait a moment and retry.",
  "errors.UPSTREAM_UNAVAILABLE": "The voice server is unavailable.",
  "errors.INTERNAL": "Something went wrong.",

  // Test-only local login (DEV_LOGIN_EMAIL/DEV_LOGIN_PASSWORD), non-production.
  loginEmailLabel: "Email",
  loginPasswordLabel: "Password",
  loginLocalButton: "Sign in",
  loginLocalHint:
    "Local test sign-in: the email must be on the allowlist. This form is disabled in production.",
  loginOr: "or",
  loginError_bad_credentials: "Wrong email or password.",
  loginError_dev_disabled: "Local sign-in is not enabled on this server.",
} as const;

export type MessageKey = keyof typeof enMessages;

/** Every locale must provide exactly the English key set. */
export type Messages = Record<MessageKey, string>;

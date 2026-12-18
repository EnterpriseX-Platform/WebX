// What the sign-in page offers and says, apart from the page: the two engines a person can sign in to, and the messages a failed
// sign-in is told in. Studio's page shows them as written; another page can translate them by their names.

export const ENGINES = [
  { id: "strapi" as const, label: "Strapi", sub: "Sign in with your Strapi administrator account.", idLabel: "Email", idPlaceholder: "admin@example.com", idType: "email" as const, pwLabel: "Password", pwPlaceholder: "••••••••" },
  { id: "wordpress" as const, label: "WordPress", sub: "Sign in with your WordPress username and Application Password.", idLabel: "Username", idPlaceholder: "org-editor", idType: "text" as const, pwLabel: "Application Password", pwPlaceholder: "xxxx xxxx xxxx xxxx" },
];
export type EngineId = (typeof ENGINES)[number]["id"];

export const SSO_ERRORS: Record<string, string> = {
  missing_tenant: "No workspace specified for SSO sign-in.",
  sso_disabled: "SSO isn't enabled for this workspace.",
  sso_expired: "Your sign-in attempt expired — please try again.",
  sso_failed: "SSO sign-in failed — please try again or contact an administrator.",
  // sign-in through webx-control (C4 step 6): its reasons (webx-control/src/sessions.rs) and Studio's own
  sso_unavailable: "The sign-in service cannot be reached — please try again shortly.",
  unknown_workspace: "There is no workspace with that name.",
  control_engine_not_ready: "This workspace cannot be opened with your organisation's account yet.",
  legacy_retired: "Signing in with an engine account has been retired: sign in with your organisation's account.",
  not_a_member: "Your account is not a member of this workspace. Ask one of its administrators to add you.",
  unknown_user: "There is no account for you in this workspace. Ask one of its administrators to add you.",
  // a person two workspaces list: a sign-in opens the workspace Studio resolves them to, so only that one's provider signs them in
  other_workspace: "Your address belongs to another workspace too, which a sign-in here would not open. Sign in through that workspace's single sign-on, or with your password.",
  user_disabled: "Your account is disabled.",
  email_not_verified: "Your organisation's sign-in has not verified your e-mail address.",
  issuer_mismatch: "That is not this workspace's sign-in provider.",
  subject_changed: "Your e-mail address already signs in here as someone else. Ask an administrator to fix the link.",
  super_admin_needs_operator_link: "A platform administrator signs in only through an account an operator has linked.",
  workspace_legacy: "This workspace does not use your organisation's sign-in.",
  workspace_not_configured: "This workspace does not use your organisation's sign-in.",
  mfa_required: "This workspace requires a second factor: sign in again and enter your code.",
  // E2, "Require single sign-on": the password sign-in answers with this reason (lib/cms/signOnRules.ts has the same words for the server)
  sso_required: "This workspace requires single sign-on. Sign in with your organisation's account.",
};

/** The messages the page writes itself, by the name `errKey` (useSignIn.ts) gives them. */
export const OWN_ERRORS = {
  need_workspace: "Enter your workspace's name.",
  sign_in_failed: "Sign-in failed",
  verify_failed: "Verification failed",
  unreachable: "Cannot reach the server",
} as const;

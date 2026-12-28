export type NavItem = { id: string; label: string; icon: string; k: number; group: string };

export const GROUPS: Record<string, string> = {
  main: "Workspace",
  build: "Build",
  admin: "Administration",
};

export const NAV: NavItem[] = [
  { id: "dashboard", label: "Dashboard", icon: "home", k: 1, group: "main" },
  { id: "content", label: "Content", icon: "doc", k: 2, group: "main" },
  { id: "forms", label: "Forms", icon: "inbox", k: 3, group: "main" },
  { id: "search", label: "AI Search", icon: "spark", k: 4, group: "main" },
  { id: "analytics", label: "Analytics", icon: "chart", k: 14, group: "main" },
  { id: "agent", label: "Agent", icon: "spark", k: 23, group: "main" },
  { id: "builder", label: "Visual Builder", icon: "layout", k: 5, group: "build" },
  { id: "reviews", label: "Reviews", icon: "check", k: 6, group: "build" },
  { id: "releases", label: "Releases", icon: "package", k: 7, group: "build" },
  { id: "branding", label: "Branding", icon: "palette", k: 8, group: "build" },
  { id: "media", label: "Media Library", icon: "img", k: 22, group: "build" },
  { id: "users", label: "Users & Roles", icon: "users", k: 9, group: "admin" },
  { id: "field-access", label: "Field Access", icon: "lock", k: 10, group: "admin" },
  { id: "audit", label: "Audit Log", icon: "shield", k: 11, group: "admin" },
  { id: "content-audit", label: "Content Audit", icon: "activity", k: 12, group: "admin" },
  { id: "consent", label: "Cookie Consent", icon: "cookie", k: 15, group: "admin" },
  { id: "schema", label: "Schema / SEO", icon: "code", k: 16, group: "admin" },
  { id: "billing", label: "Plans & Billing", icon: "card", k: 17, group: "admin" },
  { id: "compliance", label: "Compliance & Trust", icon: "shield", k: 18, group: "admin" },
  { id: "status", label: "Status & Observability", icon: "activity", k: 19, group: "admin" },
  { id: "tokens", label: "API & Tokens", icon: "code", k: 13, group: "admin" },
  { id: "sso", label: "Single Sign-On", icon: "lock", k: 20, group: "admin" },
  { id: "roles", label: "Custom Roles", icon: "lock", k: 21, group: "admin" },
];

/** Screens that exist only where plans do: with the plan limits off (WEBX_PLAN_LIMITS, lib/plans.ts) there is nothing to buy or
 * to be limited by, so no menu, rail or command offers them. */
const PLAN_SCREENS = new Set(["billing"]);

/** A section is the open one when the address is it or below it: Content is not open on /content-audit. */
export const isOpenSection = (pathname: string, id: string): boolean => pathname === "/" + id || pathname.startsWith("/" + id + "/");

/** The screens to offer: all of NAV, or all but the plan screens. `planLimits` is useTenant().planLimits. */
export const navFor = (planLimits: boolean): NavItem[] => (planLimits ? NAV : NAV.filter((n) => !PLAN_SCREENS.has(n.id)));

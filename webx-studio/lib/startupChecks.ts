// What Studio refuses to run with in production (called from instrumentation.ts when the server starts).
import { planLimitsProblems } from "./plans";

/** The scheduler account's password as strapi-cms/src/seed/seed.ts used to fall back to it: written in a public repository.
 * Keep in step with strapi-cms/src/utils/scheduler-credentials.ts. */
export const PUBLIC_DEFAULT_SCHEDULER_PASSWORD = "WebxSched@2569";

type Env = Record<string, string | undefined>;

/** What in this environment is a secret everyone can read. */
export function publicDefaults(env: Env): string[] {
  const found: string[] = [];
  if (env.STRAPI_SCHEDULER_PASSWORD === PUBLIC_DEFAULT_SCHEDULER_PASSWORD) {
    found.push(
      "STRAPI_SCHEDULER_PASSWORD is the default written in the public repository (strapi-cms/src/seed/seed.ts). " +
      "The scheduler is a Super Admin, so anyone who has read the code can sign in to Strapi as it. Set a private " +
      "password in STRAPI_SCHEDULER_PASSWORD on Strapi and here, and change the account's password if it was created with the default.",
    );
  }
  return found;
}

/** Sign-in through webx-control (C4 step 6) switched on but not set up: WEBX_CONTROL_IDENTITY must be off, both or control,
 * and anything but off needs the control plane's address and the broker credential, or nobody could sign in that way while
 * the sign-in page offers it. Checked in every mode, development included. */
export function identityProblems(env: Env): string[] {
  const raw = (env.WEBX_CONTROL_IDENTITY || "off").trim().toLowerCase();
  if (raw === "off") return [];
  if (raw !== "both" && raw !== "control") return [`WEBX_CONTROL_IDENTITY must be off, both or control, not "${env.WEBX_CONTROL_IDENTITY}".`];
  const missing = ["WEBX_CONTROL_URL", "WEBX_CONTROL_AUTH_TOKEN"].filter((k) => !(env[k] || "").trim());
  if (missing.length) return [`WEBX_CONTROL_IDENTITY=${raw} needs ${missing.join(" and ")} (the broker credential webx-control was started with).`];
  if ((env.WEBX_CONTROL_AUTH_TOKEN || "").trim() === (env.WEBX_CONTROL_SERVICE_TOKEN || "").trim()) {
    return ["WEBX_CONTROL_AUTH_TOKEN must not be the same value as WEBX_CONTROL_SERVICE_TOKEN: the broker credential signs people in, the service token is shared with Strapi and the workers."];
  }
  return [];
}

/** Throws when sign-in through webx-control is switched on but not set up, or the plan-limits switch holds a word that is none of
 * on, off or auto (every mode), and in production when a secret is still the public default, so the server does not come up
 * exposed. */
export function assertSafeToStart(env: Env): void {
  const identity = identityProblems(env);
  if (identity.length) throw new Error("WebX Studio will not start: " + identity.join(" "));
  const limits = planLimitsProblems(env);
  if (limits.length) throw new Error("WebX Studio will not start: " + limits.join(" "));
  if (env.NODE_ENV !== "production") return;
  const found = publicDefaults(env);
  if (found.length) throw new Error("WebX Studio will not start in production: " + found.join(" "));
}

/**
 * Says why on stderr, then ends the process with status 1 once the message has been written.
 *
 * Throwing from instrumentation's register() is not a refusal on its own: Next logs the error as an unhandled rejection and
 * leaves the process up, listening, answering 500 to every request (seen on Next 15.5 with `next start`), so a container
 * looks started and is only ever unhealthy. A refusal to start should end the process, where a supervisor and
 * `docker compose up` both see it. `exit` can be replaced, for tests.
 */
export function failFast(message: string, exit: (code: number) => void = (code) => process.exit(code)): Promise<void> {
  return new Promise((resolve) => {
    process.stderr.write(`\n${message}\n`, () => { exit(1); resolve(); });
  });
}

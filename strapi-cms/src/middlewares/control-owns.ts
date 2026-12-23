/* C6 (docs/target-architecture.md): Strapi as a content engine only. With WEBX_CONTROL_OWNS=1 its copies of what webx-control
 * holds are switched off: their REST routes and content-manager screens answer 410 Gone and say where the data is. That is the
 * bookkeeping of C3 (the audit log, page templates and versions, the agent's threads, reviews, releases), the visitors' rows
 * and runtime routes of C5 (cookie choices, search statistics, the four form inboxes and their submit and tracking routes, the
 * captcha, the assistant), the job queue (C5), and field policies and menu items once WEBX_CONTROL_HOLDS names them (C3). The tables
 * stay as they are: dropping them could not be undone, and nothing reads them.
 *
 * What stays: the content types, media, Strapi's own users and roles, the workspaces' own records (the content's tenant relation names
 * them, until a later step), custom roles (the engines' own enforcement for anyone not acting on webx-control's token reads them,
 * until C4 step 11 retires that way in), and the internal routes the engines use. Turn it on only once Studio reads each of these
 * from webx-control alone (WEBX_CONTROL_OWNS=1 there too, with WEBX_CONTROL_QUEUE=1) and the public sites use PUBLIC_CONTROL_URL.
 * Unset: nothing is switched off. */
import { controlHolds } from '../utils/control-holds';
import { routedPath } from '../utils/routed-path';

const ALWAYS: Record<string, string> = {
  'api::audit-log.audit-log': 'audit-logs',
  'api::page-template.page-template': 'page-templates',
  'api::page-version.page-version': 'page-versions',
  'api::agent-thread.agent-thread': 'agent-threads',
  'api::review.review': 'reviews',
  'api::release.release': 'releases',
  'api::consent-log.consent-log': 'consent-logs',
  'api::search-stat.search-stat': 'search-stats',
  'api::complaint.complaint': 'complaints',
  'api::application.application': 'applications',
  'api::registration.registration': 'registrations',
  'api::contact-message.contact-message': 'contact-messages',
  'api::agent-job.agent-job': 'agent-jobs',
  'api::agent-schedule.agent-schedule': 'agent-schedules',
};
const WHEN_HELD: Record<string, [string, string]> = {
  'field-policy': ['api::field-policy.field-policy', 'field-policies'],
  'menu-item': ['api::menu-item.menu-item', 'menu-items'],
};
/** The visitors' routes webx-control serves (C5) that are not a type's REST route. */
const RUNTIME = ['/api/captcha', '/api/assist/', '/api/search-stats/log'];

/** What a request reaches that webx-control holds, or null. */
export function movedTarget(path: string, env: Record<string, string | undefined> = process.env): string | null {
  if (env.WEBX_CONTROL_OWNS !== '1') return null;
  const moved: Record<string, string> = { ...ALWAYS };
  for (const [name, [uid, plural]] of Object.entries(WHEN_HELD)) if (controlHolds(name, env)) moved[uid] = plural;
  const cm = /^\/content-manager\/(?:collection-types|single-types)\/([^/?]+)/.exec(path);
  if (cm) {
    const uid = decodeURIComponent(cm[1]);
    return uid in moved ? uid : null;
  }
  const api = /^\/api\/([a-z0-9-]+)(?:\/|$)/.exec(path);
  if (api && Object.values(moved).includes(api[1])) return `/api/${api[1]}`;
  const rt = RUNTIME.find((r) => path === r || path.startsWith(r.endsWith('/') ? r : r + '/') || (r.endsWith('/') && path.startsWith(r)));
  return rt ?? null;
}

export default () => async (ctx: any, next: () => Promise<void>) => {
  const moved = movedTarget(routedPath(ctx.path));
  if (!moved) return next();
  ctx.status = 410;
  ctx.body = { data: null, error: { status: 410, name: 'GoneError', message: `${moved} is kept by webx-control now (WEBX_CONTROL_OWNS=1, C6).`, details: {} } };
};

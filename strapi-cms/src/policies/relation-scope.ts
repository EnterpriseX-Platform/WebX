import { placeOfRequest } from '../index';

/**
 * global::relation-scope — the routes of Strapi's admin panel that offer and list the entries a relation links (utils/relation-routes.ts).
 *
 * The routes read the entries straight from the database, below the hook that scopes every document to the workspace of the person who
 * asks. This places the request in its workspace, as the hook does (who a service account acts for, else the workspace that lists the
 * account), and says so in the request's state (`relationScope`), which limits what the database reads of the workspace-scoped types
 * return while the request is served, and the page of the workspaces' own records that a relation to a workspace offers is the
 * workspace's alone. A request that links what it chooses (a Super Admin, whatever workspace lists them; one signed in with an API token)
 * is placed in none, and an account that no workspace lists is refused, as the hook refuses it.
 */
export default async (policyCtx: any, _config: any, { strapi }: { strapi: any }) => {
  const { workspace, linksAnything } = await placeOfRequest(strapi);
  const state = policyCtx.state;
  if (!state) return true;
  const within = workspace && !linksAnything ? workspace : null;
  state.relationScope = within ? within.key : undefined;
  // what the entries offered are of, and the workspace's number: the records of the workspaces themselves are offered to a workspace as its own only
  state.relationScopeId = within && typeof within.id === 'number' ? within.id : undefined;
  state.relationTarget = within ? strapi.getModel?.(policyCtx.params?.model)?.attributes?.[policyCtx.params?.targetField]?.target : undefined;
  return true;
};

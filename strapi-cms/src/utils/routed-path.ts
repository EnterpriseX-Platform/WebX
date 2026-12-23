/* The path a request is routed by.
 *
 * Strapi's router answers a path without regard to case and with or without a slash at its end: /api/complaints, /api/complaints/ and
 * /API/Complaints are one route. Each rule that is keyed on a path (the CAPTCHA a form asks, the workspace a request is for, the limits on
 * sign-in and on the API, what webx-control holds) reads the path the same way: in lower case, with no slash at its end.
 */
export function routedPath(path: unknown): string {
  const lower = typeof path === 'string' ? path.toLowerCase() : '';
  const bare = lower.replace(/\/+$/, '');
  return bare === '' && lower !== '' ? '/' : bare;
}

/** Whether the path is the API's or below it. */
export function underApi(path: unknown): boolean {
  const p = routedPath(path);
  return p === '/api' || p.startsWith('/api/');
}

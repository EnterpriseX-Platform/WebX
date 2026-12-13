/* C3's rest (docs/target-architecture.md): types whose copy moves from Strapi to webx-control once the operator names them in
 * WEBX_CONTROL_HOLDS (comma-separated, the same value as Studio's): field-policy, menu-item, tenant. Strapi reads a held type from
 * webx-control where it needs one (the field policies it applies to every write); Studio writes them there. */
export function controlHolds(name: string, env: Record<string, string | undefined> = process.env): boolean {
  return (env.WEBX_CONTROL_HOLDS || '').split(',').map((s) => s.trim()).includes(name);
}

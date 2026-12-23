/* The stock upload plugin's upload service, which this engine holds in two ways (utils/upload-links.ts, utils/upload-placement.ts).
 *
 * The plugin makes its service as it makes every service: a function of the application, or an object. Each way of holding it wraps the
 * service's own `upload`, once, whichever of the two the plugin gives and however many times the plugin's definition is passed through.
 */

/** The plugin's definition with `wrap` applied once to its upload service (`mark` says which hold it is), which stays the plugin's own: only
 * its `upload` is changed, by `wrap`. */
export function onUploadService(plugin: any, mark: symbol, wrap: (service: any) => void): any {
  const make = plugin?.services?.upload;
  if (!make || make[mark]) return plugin;
  const hold = (service: any) => {
    if (!service || typeof service.upload !== 'function' || service[mark]) return service;
    wrap(service);
    service[mark] = true;
    return service;
  };
  if (typeof make !== 'function') {
    hold(make);
    return plugin;
  }
  const held: any = (...args: any[]) => hold(make(...args));
  held[mark] = true;
  plugin.services.upload = held;
  return plugin;
}

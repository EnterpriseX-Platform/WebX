/* What a message sent through the email plugin's routes is made of.
 *
 * The plugin's send route (the admin panel's `POST /email/` and the content API's `POST /api/email`) hands the request's body, whole, to the
 * mail provider, and the provider builds the message from whatever fields it is given. Some of them are more than text: `attachments`,
 * `alternatives`, `icalEvent`, `raw` and an `html` or `text` that is an object with a `path` or an `href` name a file on the engine's disk
 * or an address to fetch, and the message carries what is read; `from`, `sender`, `envelope`, `headers`, `dkim`, `list` and a per-message
 * `auth` say who the message is from and how it is sent; `attachDataUrls` makes the provider read the files an html body names.
 *
 * A message sent through the routes is who it is for, a subject and a body, each as text, and no more:
 *
 *   to, cc, bcc   text, or a list of text (the addresses it is for);
 *   replyTo       text;
 *   subject       text;
 *   text, html    text.
 *
 * Any other field, any of these that is not text, a message that is for no one, and a message past the sizes below refuse the request as a
 * whole (400), before anything is sent. The plugin's service, which the engine's own mail goes through (a form's notice to the person who
 * filled it in or to its administrators) and the mails of the users-permissions plugin, has its `send` held to the same message, which may
 * also say who it is from (`from`): the fields that name a file or an address to fetch, or say how a message is sent, are refused there as
 * on the routes (holdServiceSends). The panel's password recovery is not sent through it: it is the service's `sendTemplatedEmail`, which
 * calls the provider itself with a text its own template makes of the account's data, and takes nothing a caller writes. The mail provider
 * of config/plugins.ts is also set to
 * refuse a file or an address in the content of a message (disableFileAccess, disableUrlAccess), which is what is built from the message, and
 * not everything the provider can be asked to read: the fields above are what keeps the rest out.
 *
 * Sizes, which the engine's own mails fit well under: a message is for at most ADDRESSES addresses (to, cc and bcc together, a string
 * holding several counting each), an address is at most ADDRESS characters, a subject SUBJECT, and a text or an html body BODY.
 */
import { errors } from '@strapi/utils';

/** the fields that name who a message is for: text, or a list of text */
export const ADDRESS_FIELDS: readonly string[] = ['to', 'cc', 'bcc'];
/** the other fields of a message: text */
export const TEXT_FIELDS: readonly string[] = ['replyTo', 'subject', 'text', 'html'];
/** the one field more that the plugin's service takes, from the engine's own code and Strapi's: who the message is from (text) */
export const SERVICE_TEXT_FIELDS: readonly string[] = [...TEXT_FIELDS, 'from'];
/** how much of each a message holds */
export const LIMITS = { ADDRESSES: 100, ADDRESS: 320, SUBJECT: 1000, BODY: 200_000 } as const;

/** What the address field of a form that writes to the person who filled it in is held to (a complaint, an application, a registration):
 * one address and nothing else, so that the mail goes to one person. No space, comma, semicolon, colon, angle bracket, parenthesis or square
 * bracket, quote mark, backslash or line break, and one "@" with something on each side of it, within ADDRESS characters. */
const PLAIN_ADDRESS = /^[^\s@,;:<>()[\]\\"]+@[^\s@,;:<>()[\]\\"]+$/;
export const PLAIN_ADDRESS_REFUSED = 'The e-mail address is one address and nothing else: no list, no name with an address in angle brackets, no second line.';
export function isPlainAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length <= LIMITS.ADDRESS && PLAIN_ADDRESS.test(value);
}
/** Why a form's address field is refused, or null when it is left out or empty (a form may be sent with no address) or is one plain address
 * (spaces around it do not count). */
export function addressRefusal(value: unknown): string | null {
  const v = typeof value === 'string' ? value.trim() : value;
  if (v === undefined || v === null || v === '') return null;
  return isPlainAddress(v) ? null : PLAIN_ADDRESS_REFUSED;
}

export type PlainMessage = { message: Record<string, string | string[]> } | { refused: string };

/** The addresses a field names: each of a list, and each part of a text that holds several (a comma or a semicolon between them), not the
 * blank ones. */
const addressesOf = (value: string | string[]): string[] => (Array.isArray(value) ? value : [value]).flatMap((s) => s.split(/[,;]/)).map((s) => s.trim()).filter(Boolean);

/** Why a message that is made of the right fields is still no message: it is for no one, or it is past a size. */
function tooMuch(message: Record<string, string | string[]>): string | null {
  const recipients = ADDRESS_FIELDS.flatMap((name) => (message[name] === undefined ? [] : addressesOf(message[name])));
  if (!recipients.length) return 'A message is for at least one address: name it in to, cc or bcc.';
  if (recipients.length > LIMITS.ADDRESSES) return `A message is for at most ${LIMITS.ADDRESSES} addresses (to, cc and bcc together).`;
  const longAddress = [...recipients, ...['replyTo', 'from'].flatMap((name) => (typeof message[name] === 'string' ? [message[name] as string] : []))].some((a) => a.length > LIMITS.ADDRESS);
  if (longAddress) return `An address is at most ${LIMITS.ADDRESS} characters.`;
  if (typeof message.subject === 'string' && message.subject.length > LIMITS.SUBJECT) return `A subject is at most ${LIMITS.SUBJECT} characters.`;
  for (const name of ['text', 'html']) if (typeof message[name] === 'string' && (message[name] as string).length > LIMITS.BODY) return `A ${name} body is at most ${LIMITS.BODY} characters.`;
  return null;
}

const named = (names: string[]): string => names.slice(0, 10).map((n) => JSON.stringify(n.length > 40 ? `${n.slice(0, 40)}…` : n)).join(', ') + (names.length > 10 ? ' and more' : '');

/** The message a request's body says, with the fields above and no other, each as text, for someone and within the sizes; or why it is
 * refused. A field that is `null` or absent is not there. `sender` says who sends it: a request (the routes), or the engine's own code and
 * Strapi's (the plugin's service), which may also say who it is from. */
export function plainMessage(body: unknown, sender: 'request' | 'service' = 'request'): PlainMessage {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { refused: 'A message is sent as an object made of its fields.' };
  const textFields = sender === 'service' ? SERVICE_TEXT_FIELDS : TEXT_FIELDS;
  const message: Record<string, string | string[]> = {};
  const notAccepted: string[] = [];
  const notText: string[] = [];
  for (const [name, value] of Object.entries(body as Record<string, unknown>)) {
    const addresses = ADDRESS_FIELDS.includes(name);
    if (!addresses && !textFields.includes(name)) { notAccepted.push(name); continue; }
    if (value === null || value === undefined) continue;
    if (typeof value === 'string' || (addresses && Array.isArray(value) && value.every((v) => typeof v === 'string'))) message[name] = value as string | string[];
    else notText.push(name);
  }
  if (!notAccepted.length && !notText.length) {
    const refused = tooMuch(message);
    return refused ? { refused } : { message };
  }
  const why: string[] = [];
  if (notAccepted.length) why.push(`A message is made of ${[...ADDRESS_FIELDS, ...textFields].join(', ')}, and no other field; not accepted: ${named(notAccepted)}.`);
  if (notText.length) why.push(`Each field of a message is text (to, cc and bcc may be a list of text); not text: ${named(notText)}.`);
  return { refused: why.join(' ') };
}

const HELD = Symbol.for('webx.email-plain-message');

/** The plugin's send handler, held to the message above: the body it hands the provider is the one `plainMessage` made of the request's, or
 * the request is refused. It is the one handler of both routes. Everything else of the plugin is as it is. */
export function holdPlainMessages(plugin: any): any {
  const controller = plugin?.controllers?.email;
  const original = controller?.send;
  if (!controller || typeof original !== 'function' || original[HELD]) return plugin;
  const held = async function (this: unknown, ctx: any, ...rest: unknown[]) {
    const checked = plainMessage(ctx?.request?.body);
    if ('refused' in checked) throw new errors.ValidationError(checked.refused);
    ctx.request.body = checked.message;
    return original.call(this, ctx, ...rest);
  };
  (held as any)[HELD] = true;
  plugin.controllers = { ...plugin.controllers, email: { ...controller, send: held } };
  return plugin;
}

const SERVICE_HELD = Symbol.for('webx.email-service-plain-message');

/** The plugin's email service with its `send` held to the same message (the engine's own mail, and Strapi's, are sent through it): the one
 * `plainMessage` makes of what it is handed (which may also say who it is from), or the call is refused, as the routes' are. The plugin
 * makes the service as it makes every service, a function of the application or an object; either way the service's own `send` is wrapped
 * once, however many times the plugin's definition is passed through. Everything else of the service is as it is. */
export function holdServiceSends(plugin: any): any {
  const make = plugin?.services?.email;
  if (!make || make[SERVICE_HELD]) return plugin;
  const hold = (service: any) => {
    if (!service || typeof service.send !== 'function' || service[SERVICE_HELD]) return service;
    const original = service.send;
    service.send = async function send(this: unknown, options: unknown, ...rest: unknown[]) {
      const checked = plainMessage(options, 'service');
      if ('refused' in checked) throw new errors.ValidationError(checked.refused);
      return original.call(this, checked.message, ...rest);
    };
    service[SERVICE_HELD] = true;
    return service;
  };
  if (typeof make !== 'function') {
    hold(make);
    return plugin;
  }
  const held: any = (...args: any[]) => hold(make(...args));
  held[SERVICE_HELD] = true;
  plugin.services = { ...plugin.services, email: held };
  return plugin;
}

/* The stock upload plugin's one way of linking a file to an entry when the file is made.
 *
 * Its upload route takes three more fields beside the files, `ref` (a content type), `refId` (an entry's number) and `field` (a media
 * field), and links the file it makes to that entry's field. A file is linked to an entry in the entry (the media field of a write, which
 * the hook in src/index.ts holds to the rule of utils/media-links.ts), so the upload service refuses a request that carries these fields,
 * for whoever makes it and whichever route it came by (the admin panel's, the content API's): nothing here sends them, and the panel
 * does not.
 */
import { errors } from '@strapi/utils';
import { onUploadService } from './upload-service';

const LINK_FIELDS = ['ref', 'refId', 'field'];
const HELD = Symbol.for('webx.upload-links-held');

export const LINK_ON_UPLOAD_REFUSED = 'A file is linked to an entry in the entry, not when it is uploaded: upload it, then choose it in the entry.';

/** Whether the data of an upload names an entry to link the new file to. */
export function namesAnEntry(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const d = data as Record<string, unknown>;
  return LINK_FIELDS.some((k) => d[k] !== undefined && d[k] !== null && d[k] !== '');
}

function refuseLinks(service: any): void {
  const original = service.upload;
  service.upload = async function upload(this: any, input: any, ...rest: any[]) {
    if (namesAnEntry(input?.data)) throw new errors.ForbiddenError(LINK_ON_UPLOAD_REFUSED);
    return original.call(this, input, ...rest);
  };
}

/** The plugin's definition with its upload service made to refuse such a request. The service is the plugin's own, made as it makes it
 * (a function of the application, or an object), and only its `upload` is wrapped. */
export function holdUploadLinks(plugin: any): any {
  return onUploadService(plugin, HELD, refuseLinks);
}

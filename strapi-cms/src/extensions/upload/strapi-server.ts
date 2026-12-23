// The stock upload plugin, with a policy on the routes of its admin panel that read, change or remove a file that is already there
// (policies/upload-scope.ts, utils/upload-routes.ts), and with its upload service made to place what a service account uploads for a person
// in that person's workspace (utils/upload-placement.ts) and to refuse a request that links the new file to an entry
// (utils/upload-links.ts). The plugin itself is Strapi's; only its route list and that one service function are touched.
import { holdUploadRoutes } from '../../utils/upload-routes';
import { holdUploadLinks } from '../../utils/upload-links';
import { placeUploads } from '../../utils/upload-placement';

export default (plugin: any) => holdUploadLinks(placeUploads(holdUploadRoutes(plugin)));

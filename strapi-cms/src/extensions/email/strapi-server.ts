// The stock email plugin (the mail of Strapi's admin panel and API). Its admin route that sends a message is a Super Admin's
// (policies/super-admin-only.ts, utils/super-admin-routes.ts), its one send handler, which both routes use, hands the provider a message
// made of who it is for, a subject and a text or html body, each as text, for someone and within sizes, and refuses any other field, and its
// service's `send`, which the engine's own mail and the users-permissions plugin's go through, is held to the same message
// (utils/email-message.ts).
// The plugin itself is Strapi's; only its route list, that handler and that function are touched.
import { holdToSuperAdmin, EMAIL_SUPER_ADMIN_ROUTES } from '../../utils/super-admin-routes';
import { holdPlainMessages, holdServiceSends } from '../../utils/email-message';

export default (plugin: any) => holdServiceSends(holdPlainMessages(holdToSuperAdmin(plugin, EMAIL_SUPER_ADMIN_ROUTES)));

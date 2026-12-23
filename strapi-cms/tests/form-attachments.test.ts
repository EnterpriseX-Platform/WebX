// A visitor's form that takes a file (the complaint form's attachment, the job application's résumé) makes the file and then the entry that
// links it, in one request. The hook of the workspace-scoped types holds a link to the files a workspace holds and the writer's own
// (src/utils/media-links.ts); the file the form has just made is neither, so the form says it made it (markFilesMadeHere) and the entry is
// made with the link. A form with no file, or whose file could not be made, makes the entry with no link.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import complaint from '../src/api/complaint/controllers/complaint';
import application from '../src/api/application/controllers/application';
import { invalidateAdminTenants } from '../src/utils/custom-role';
import { fakeStrapi } from './support/fake-registry';

beforeEach(() => invalidateAdminTenants());

const ACME = 3;
const MODELS = {
  'api::complaint.complaint': { attributes: { subject: { type: 'string' }, attachment: { type: 'media' } } },
  'api::application.application': { attributes: { position: { type: 'string' }, resume: { type: 'media' } } },
};
const header = (h: Record<string, string> = {}) => (name: string) => h[name.toLowerCase()] ?? '';

/** a Strapi whose document service is the hook of the workspace-scoped types in front of an entry that is made, and whose upload service
 * makes file `made` (or fails) */
function world(upload: () => Promise<any[]>) {
  const rows = [{ id: ACME, key: 'acme', name: 'ACME', active: true, domains: ['acme.example'], adminEmails: [], customRoleAssignments: {} }];
  const f = fakeStrapi(rows, {
    accounts: {}, files: [{ id: 41, documentId: 'f-41', name: 'made.png', tenant: null, createdBy: null }, { id: 5, documentId: 'f-5', name: 'someone-elses.png', tenant: null, createdBy: null }],
    models: MODELS, others: { 'api::field-policy.field-policy': [], 'api::complaint.complaint': [], 'api::application.application': [] },
  });
  const hook = f.hook();
  const created: any[] = [];
  const strapi: any = {
    ...f.strapi,
    plugin: () => ({ service: () => ({ upload }) }),
    contentType: (uid: string) => ({ uid, ...MODELS[uid as keyof typeof MODELS], kind: 'collectionType' }),
    documents: (uid: string) => ({
      create: async (params: any) => hook({ uid, action: 'create', params }, async () => { created.push({ uid, data: params.data }); return { ref: 'REF-1' }; }),
    }),
  };
  return { f, strapi, created };
}
/** a visitor's request to a site of acme's, with the form's fields and the file it carries (if any) */
function request(f: ReturnType<typeof world>['f'], body: any, files?: any) {
  const ctx: any = { state: { tenantKey: 'acme', tenantId: ACME }, get: header(), request: { body, files: files ?? {} }, status: 200, body: undefined };
  f.setRequest(ctx);
  return ctx;
}
const FILE = { size: 12, originalFilename: 'a.png', mimetype: 'image/png' };

test("a complaint with an attachment is made with the file the request made linked to it", async () => {
  const w = world(async () => [{ id: 41 }]);
  const ctl: any = (complaint as any)({ strapi: w.strapi });
  const ctx = request(w.f, { data: JSON.stringify({ type: 'other', subject: 's', detail: 'd', anonymous: true }) }, { 'files.attachment': FILE });
  await ctl.submit(ctx);
  assert.equal(ctx.status, 200, JSON.stringify(ctx.body));
  assert.deepEqual(ctx.body, { data: { ref: 'REF-1' } });
  assert.equal(w.created.length, 1);
  assert.equal(w.created[0].data.attachment, 41);
  assert.deepEqual(ctx.state.filesMadeHere, [41]);
});

test('a job application with a résumé is made with the file the request made linked to it', async () => {
  const w = world(async () => [{ id: 41 }]);
  const ctl: any = (application as any)({ strapi: w.strapi });
  const ctx = request(w.f, { data: JSON.stringify({ jobId: 'j1', position: 'p', name: 'n', email: 'e@x.test' }) }, { 'files.resume': FILE });
  await ctl.submit(ctx);
  assert.equal(w.created.length, 1);
  assert.equal(w.created[0].data.resume, 41);
  assert.deepEqual(ctx.state.filesMadeHere, [41]);
});

test('a form with no file, and one whose file could not be made, makes the entry with no link', async () => {
  for (const [what, upload, files] of [
    ['no file', async () => { throw new Error('not asked'); }, undefined],
    ['a file the upload service could not make', async () => { throw new Error('the provider is down'); }, { 'files.attachment': FILE }],
    ['a file that makes nothing', async () => [], { 'files.attachment': FILE }],
  ] as const) {
    const w = world(upload);
    const ctl: any = (complaint as any)({ strapi: w.strapi });
    const ctx = request(w.f, { data: JSON.stringify({ type: 'other', subject: 's', detail: 'd', anonymous: true }) }, files);
    await ctl.submit(ctx);
    assert.equal(ctx.status, 200, what);
    assert.equal(w.created.length, 1, what);
    assert.equal('attachment' in w.created[0].data, false, what);
    assert.deepEqual(ctx.state.filesMadeHere ?? [], [], what);
  }
});

test("what one request made is not another request's to link: the file of an earlier form is refused to a form that names it", async () => {
  const w = world(async () => [{ id: 41 }]);
  // the entry is made by a request that did not make file 5, whatever its data says
  const hook = w.f.hook();
  w.f.setRequest({ state: { tenantKey: 'acme', tenantId: ACME }, get: header() });
  await assert.rejects(hook({ uid: 'api::complaint.complaint', action: 'create', params: { data: { subject: 's', attachment: 5 } } }, async () => ({})), /this workspace holds it/);
});

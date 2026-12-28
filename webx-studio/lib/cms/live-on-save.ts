// Block types and icons have no draft stage in the content model (content-model/api/block-type and api/icon: draftAndPublish false):
// on Strapi, saving one is what the public site reads. The Rust engine keeps a draft of every type and its public API serves only what
// was published (rust-engine/README.md, "Write API"), so there a block type kept as a draft would reach the block type editor and the page
// builder, which list the drafts, but not the site. A save that comes back as a draft (status "draft" or "modified", which only an engine with
// a draft stage sends) is therefore published straight after, through the same route and checks as the Publish button
// (governed.publish): someone who may write but not publish, such as an Author, is refused there, and the entry stays a draft.
import { cms } from "./index";

/** Publishes a just-saved block type or icon that the engine kept as a draft. Returns whether the entry is live: true when the engine
 * keeps no draft of it (Strapi) or the publish went through, false when it stays a draft. */
export async function publishIfKeptAsDraft(uid: string, saved: any): Promise<boolean> {
  const status = saved?.status;
  if (status !== "draft" && status !== "modified") return true;
  const id = saved?.documentId ?? saved?.id;
  if (id === undefined || id === null || id === "") return false;
  try {
    await cms.publish.publish(uid, String(id));
    return true;
  } catch {
    return false;
  }
}

import { governed, isStudioRecordType } from "@/lib/cms/governance";
import { handle } from "@/lib/cms/route-helpers";

// The content types a person browses and edits (the Content and Field Access screens). Studio's own records (the workspace registry,
// field policies, the audit trail, releases, reviews, the agent's records, sign-in records, the search index, the ledgers) each have a
// screen of their own or none, and the generic routes refuse or scope them, so they are not offered as content.
export async function GET() {
  return handle(async () => (await governed.schema.listContentTypes()).filter((ct) => !isStudioRecordType(ct.uid)));
}

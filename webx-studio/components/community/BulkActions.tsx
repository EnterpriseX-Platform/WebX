// This edition has no selection column or bar: the screen's table is drawn as it always was.
import { BULK_OFF, type BulkActionsProps } from "@/components/bulk/source";

export default function BulkActions({ children }: BulkActionsProps) {
  return <>{children(BULK_OFF)}</>;
}

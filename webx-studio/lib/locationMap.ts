// What the page builder's preview of the location map block draws, apart from Leaflet itself (components/blockPreview/LocationMapPreview.tsx):
// which entries have a place on the map, when the map has to be drawn again, and what a marker's popup says. The public site has the same
// three in public-site/lib/locationMap.ts. Plain functions, so a test can run them without a browser.

export type LocationEntry = { documentId?: string; name?: string; lat?: number; lng?: number; address?: string; phone?: string };

/** An entry that has a place: both coordinates are real numbers (0 is one). */
export type MapPoint = LocationEntry & { lat: number; lng: number };

/** The entries that have a place, in the order they came. A coordinate that is missing, not a number or not finite means no place. */
export function mapPoints(entries: LocationEntry[] | null | undefined): MapPoint[] {
  return (Array.isArray(entries) ? entries : []).filter(
    (e): e is MapPoint => !!e && typeof e.lat === "number" && typeof e.lng === "number" && Number.isFinite(e.lat) && Number.isFinite(e.lng)
  );
}

/**
 * Changes when the set of places changes, or a word in a popup does, and not otherwise: the map is drawn again for a new signature only,
 * so the same entries handed over in a new array do not rebuild it.
 */
export function mapSignature(points: MapPoint[]): string {
  return JSON.stringify(points.map((p) => [p.documentId || "", p.lat, p.lng, p.name || "", p.address || "", p.phone || ""]));
}

export type PopupLine = { tag: "b" | "div"; text: string };

/** What a marker's popup says, line by line: the name in bold (empty when there is none), then the address and the phone when there are any. */
export function popupLines(p: LocationEntry): PopupLine[] {
  const lines: PopupLine[] = [{ tag: "b", text: p.name ? String(p.name) : "" }];
  if (p.address) lines.push({ tag: "div", text: String(p.address) });
  if (p.phone) lines.push({ tag: "div", text: String(p.phone) });
  return lines;
}

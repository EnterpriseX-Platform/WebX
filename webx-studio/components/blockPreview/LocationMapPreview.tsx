"use client";
// Preview-only twin of public-site/components/LocationMapClient.tsx —
// loaded via next/dynamic(..., {ssr:false}) from blocks.tsx (already
// "use client"), same reason: Leaflet touches window/document at import
// time and would throw during webx-studio's own SSR render otherwise.
//
// Leaflet (BSD-2-Clause) is used directly, as on the public site. A wrapper
// library used to sit between this file and it; it was under the Hippocratic
// License 2.1, which is not an open-source licence, so a public edition
// cannot depend on it.
//
// One addition this copy needs that the real one doesn't: RealPreview.tsx
// renders via ReactDOM.createPortal into a cross-document <iframe srcDoc>.
// This module's code executes in the PARENT window, but the map's DOM ends
// up owned by the IFRAME's document — so Leaflet's own resize listener
// (bound to the wrong `window`) never fires when only the iframe's own
// layout changes (e.g. VisualBuilder's device-width toggle). A
// ResizeObserver on the map's own container sidesteps the wrong-window
// problem entirely, since it observes the element itself regardless of
// which document owns it. For the same reason a popup is made with the
// map's own document, not this window's.
import { useEffect, useRef } from "react";
import L from "leaflet";
import markerIcon2x from "leaflet/dist/images/marker-icon-2x.png";
import markerIcon from "leaflet/dist/images/marker-icon.png";
import markerShadow from "leaflet/dist/images/marker-shadow.png";
import { mapPoints, mapSignature, popupLines, type LocationEntry, type MapPoint } from "@/lib/locationMap";

delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: (markerIcon2x as any).src ?? markerIcon2x,
  iconUrl: (markerIcon as any).src ?? markerIcon,
  shadowUrl: (markerShadow as any).src ?? markerShadow,
});

/** A marker's popup as DOM nodes of `doc`. The words come from the CMS, so they go in as text and never as HTML. */
function popupNode(doc: Document, p: MapPoint): HTMLElement {
  const box = doc.createElement("div");
  for (const line of popupLines(p)) {
    const el = doc.createElement(line.tag);
    el.textContent = line.text;
    box.appendChild(el);
  }
  return box;
}

export default function LocationMapPreview({ entries }: { entries: LocationEntry[] }) {
  const holder = useRef<HTMLDivElement>(null);
  const points = mapPoints(entries);
  // The map is drawn again (and so really re-centred) when this changes, and only then: a map keeps the centre and zoom it was
  // made with, so a new set of places needs a new map, and the same places in a new array do not.
  const sig = mapSignature(points);
  useEffect(() => {
    const el = holder.current;
    if (!el || !points.length) return;
    const map = L.map(el, { scrollWheelZoom: false }).setView([points[0].lat, points[0].lng], 12);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { attribution: "&copy; OpenStreetMap contributors" }).addTo(map);
    for (const p of points) L.marker([p.lat, p.lng]).addTo(map).bindPopup(popupNode(el.ownerDocument, p));
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);
    // Under React's strict mode (next dev) this effect runs, is cleaned up and runs again: remove() frees the container for that.
    return () => {
      ro.disconnect();
      map.remove();
    };
  }, [sig]);
  if (!points.length) return null;
  return <div ref={holder} style={{ height: "100%", width: "100%" }} />;
}

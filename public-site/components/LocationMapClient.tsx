"use client";
// The real Leaflet + OpenStreetMap implementation — only ever loaded in the
// browser (see LocationMap.tsx's ssr:false dynamic import; this module
// touches `window`/`document` at import time, which throws if evaluated
// during output:"export"'s build-time Node render).
// Leaflet (BSD-2-Clause) is used directly, with no wrapper library between this file and it: the React wrapper for Leaflet is under
// the Hippocratic License 2.1, which is not an open-source licence, so a public edition cannot depend on it.
import { useEffect, useRef } from "react";
import L from "leaflet";
import markerIcon2x from "leaflet/dist/images/marker-icon-2x.png";
import markerIcon from "leaflet/dist/images/marker-icon.png";
import markerShadow from "leaflet/dist/images/marker-shadow.png";
import { mapPoints, mapSignature, popupLines, type LocationEntry, type MapPoint } from "@/lib/locationMap";

// Leaflet's default marker icon points at relative image paths that resolve
// against the page's own origin, not the leaflet package — breaks under
// every bundler including Next.js unless explicitly reconfigured. Safe at
// module scope here since this module only ever loads client-side.
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: (markerIcon2x as any).src ?? markerIcon2x,
  iconUrl: (markerIcon as any).src ?? markerIcon,
  shadowUrl: (markerShadow as any).src ?? markerShadow,
});

/** A marker's popup as DOM nodes. The words come from the CMS, so they go in as text and never as HTML. */
function popupNode(p: MapPoint): HTMLElement {
  const box = document.createElement("div");
  for (const line of popupLines(p)) {
    const el = document.createElement(line.tag);
    el.textContent = line.text;
    box.appendChild(el);
  }
  return box;
}

export default function LocationMapClient({ entries }: { entries: LocationEntry[] }) {
  const holder = useRef<HTMLDivElement>(null);
  const points = mapPoints(entries);
  // The map is drawn again (and so really re-centred) when this changes, and only then: a map keeps the centre and zoom it was
  // made with, so a new set of places needs a new map, and the same places in a new array do not.
  const sig = mapSignature(points);
  useEffect(() => {
    const el = holder.current;
    if (!el || !points.length) return;
    const map = L.map(el, { scrollWheelZoom: false }).setView([points[0].lat, points[0].lng], 12);
    L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(map);
    for (const p of points) L.marker([p.lat, p.lng]).addTo(map).bindPopup(popupNode(p));
    // Under React's strict mode (next dev) this effect runs, is cleaned up and runs again: remove() frees the container for that.
    return () => {
      map.remove();
    };
  }, [sig]);
  if (!points.length) return null;
  return <div ref={holder} style={{ height: "100%", width: "100%" }} />;
}

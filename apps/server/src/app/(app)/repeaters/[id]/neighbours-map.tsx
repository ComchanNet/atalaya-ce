"use client";
import "leaflet/dist/leaflet.css";
import type * as Leaflet from "leaflet";
import type { Route } from "next";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { direction, distanceBetween, distanceText, offsetOf, withinReach } from "@/lib/geo";
import type { MapTiles } from "@/lib/map-tiles";
import { linkStrength, snrText, STRENGTH_LABEL, STRENGTH_STYLE } from "@/lib/snr";
import type { UnitSystem } from "@/lib/units";

interface Place {
  name: string;
  lat: number;
  lon: number;
}

/** Another node on the map. With `link`, a line joins it to this repeater, styled by its SNR. */
export interface MapPlace extends Place {
  id: string;
  /** Where its pin leads; null: nowhere (a node Atalaya does not manage). Default: its repeater page. */
  href?: string | null;
  link?: { snr: number; heard: string; recent: boolean };
}

/** The closest the map opens at, so a lone repeater shows its surroundings. */
const OPEN_ZOOM = 14;

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) {
  const el = document.createElement(tag);
  el.className = className;
  // Names come from nodes heard over the air: always text, never HTML.
  if (text !== undefined) el.textContent = text;
  return el;
}

/** This repeater's pin, its tip on the spot, with its name above. */
function hereIcon(name: string): HTMLElement {
  const box = element("div", "absolute bottom-0 left-0 flex -translate-x-1/2 flex-col items-center");
  box.append(
    element(
      "span",
      "mb-1 max-w-40 truncate rounded-full bg-ink px-2.5 py-1 text-xs font-semibold text-white",
      name,
    ),
  );
  const pin = element("span", "block");
  pin.innerHTML =
    '<svg width="26" height="32" viewBox="0 0 26 32" aria-hidden="true"><path d="M13 31s11-11.2 11-18.5A11 11 0 0 0 2 12.5C2 19.8 13 31 13 31z" fill="var(--color-primary)" stroke="white" stroke-width="2"/><circle cx="13" cy="12.5" r="4" fill="white"/></svg>';
  box.append(pin);
  return box;
}

/**
 * Where a repeater is, and the nodes around it, on a map. The browser loads the map images from the
 * tile provider (OpenStreetMap unless configured), which so learns the viewer's address and the area
 * shown, but not the repeaters: pins and links are drawn here. Without `tiles`, a plain background.
 */
export function NeighboursMap({
  here,
  others,
  units,
  tiles,
  label = "Location",
}: {
  here: Place;
  others: MapPlace[];
  /** The viewer's unit system, for distances and the scale. */
  units: UnitSystem;
  tiles: MapTiles | null;
  label?: string;
}) {
  const router = useRouter();
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<{ L: typeof Leaflet; map: Leaflet.Map } | null>(null);
  const [tilesFailed, setTilesFailed] = useState(false);

  const placed = others.map((o) => {
    const offset = offsetOf(here, o);
    const where = `${distanceText(distanceBetween(here, o), units)} ${direction(offset.east, offset.north)}`;
    const strength = o.link ? linkStrength(o.link.snr) : null;
    return {
      ...o,
      href: o.href === undefined ? `/repeaters/${o.id}` : o.href,
      strength,
      detail: o.link
        ? `${where}, ${STRENGTH_LABEL[strength!].toLowerCase()} ${snrText(o.link.snr)}, heard ${o.link.heard}`
        : where,
      where,
    };
  });
  const far = placed.filter((o) => !withinReach(here, o));
  // The page refreshes itself; the pins are redrawn only when something about them changed.
  const pins = JSON.stringify({ here, placed });
  const frame = useRef<[number, number][]>([]);
  useEffect(() => {
    frame.current = [here, ...others.filter((o) => withinReach(here, o))].map((p) => [p.lat, p.lon]);
  });

  const { lat, lon } = here;
  const tileUrl = tiles?.url;
  const attribution = tiles?.attribution;
  useEffect(() => {
    let map: Leaflet.Map | undefined;
    let gone = false;
    // Leaflet needs a window, so it is loaded in the browser only.
    void import("leaflet").then((L) => {
      if (gone || !box.current) return;
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const touch = window.matchMedia("(pointer: coarse)").matches;
      map = L.map(box.current, {
        zoomControl: false,
        attributionControl: false,
        minZoom: 2,
        maxZoom: 19,
        // One finger scrolls the page past the map; two move and zoom it.
        dragging: !touch,
        // The wheel scrolls the page until the map is clicked.
        scrollWheelZoom: false,
        zoomAnimation: !still,
        fadeAnimation: !still,
        markerZoomAnimation: !still,
      });
      const m = map;
      m.on("focus", () => m.scrollWheelZoom.enable());
      m.on("blur", () => m.scrollWheelZoom.disable());
      m.fitBounds(L.latLngBounds(frame.current.length ? frame.current : [[lat, lon]]), {
        padding: [36, 36],
        maxZoom: OPEN_ZOOM,
        animate: false,
      });
      L.control
        .scale({ position: "bottomleft", metric: units === "metric", imperial: units === "imperial" })
        .addTo(m);
      L.control.attribution({ prefix: false }).addTo(m);
      L.control.zoom({ position: "bottomright" }).addTo(m);
      if (tileUrl)
        L.tileLayer(tileUrl, {
          ...(attribution ? { attribution } : {}),
          maxZoom: 19,
          // The provider sees which site shows its map (OpenStreetMap asks for this), not which page.
          referrerPolicy: "strict-origin-when-cross-origin",
        })
          .on("tileerror", () => setTilesFailed(true))
          .on("tileload", () => setTilesFailed(false))
          .addTo(m);
      setView({ L, map: m });
    });
    return () => {
      gone = true;
      map?.remove();
      setView(null);
    };
  }, [lat, lon, units, tileUrl, attribution]);

  useEffect(() => {
    if (!view) return;
    const { L, map } = view;
    const data = JSON.parse(pins) as { here: Place; placed: typeof placed };
    const layer = L.layerGroup().addTo(map);
    const from: [number, number] = [data.here.lat, data.here.lon];

    // Weakest first, so the strong ones draw on top; old ones faded.
    for (const o of data.placed.filter((p) => p.link).sort((a, b) => a.link!.snr - b.link!.snr)) {
      const style = STRENGTH_STYLE[o.strength!];
      const recent = o.link!.recent;
      const to: [number, number] = [o.lat, o.lon];
      // An edge in the background's color keeps the line readable over the map.
      L.polyline([from, to], {
        color: "var(--color-card)",
        weight: recent ? 6 : 4,
        opacity: recent ? 0.7 : 0.4,
        interactive: false,
      }).addTo(layer);
      L.polyline([from, to], {
        color: style.color,
        weight: recent ? 3 : 2,
        opacity: recent ? 1 : 0.6,
        interactive: false,
        ...(style.dash ? { dashArray: style.dash } : {}),
      }).addTo(layer);
    }

    for (const o of data.placed) {
      const dot = element("span", "block size-3.5 rounded-full border-2 border-white bg-neutral shadow-md");
      if (o.strength) dot.style.background = STRENGTH_STYLE[o.strength].color;
      const text = `${o.name}, ${o.detail}`;
      const marker = L.marker([o.lat, o.lon], {
        icon: L.divIcon({ className: "at-map-pin", html: dot, iconSize: [28, 28] }),
        title: text,
        riseOnHover: true,
      }).addTo(layer);
      marker.getElement()?.setAttribute("aria-label", text);

      const popup = element("div", "grid gap-0.5 text-[13px]");
      popup.append(
        element("strong", "font-semibold", o.name),
        element("span", "text-muted-foreground", o.detail),
      );
      if (o.href) {
        const href = o.href;
        const open = element("a", "font-medium text-primary-strong", "Open repeater");
        open.href = href;
        open.addEventListener("click", (e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
          e.preventDefault();
          router.push(href as Route);
        });
        popup.append(open);
      }
      marker.bindPopup(popup, { maxWidth: 220, offset: [0, -2] });
    }

    L.marker(from, {
      icon: L.divIcon({ className: "", html: hereIcon(data.here.name), iconSize: [0, 0] }),
      interactive: false,
      keyboard: false,
      zIndexOffset: 1000,
    }).addTo(layer);

    return () => {
      layer.remove();
    };
  }, [view, pins, router]);

  return (
    <section aria-label={label} className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
      <div className="relative isolate aspect-[30/26] w-full overflow-hidden rounded-[20px] border border-border bg-surface">
        <div ref={box} aria-label={`Map: ${label}`} role="group" className="at-map absolute inset-0" />
      </div>
      <p className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
        <span className="font-mono">
          {lat.toFixed(5)}, {lon.toFixed(5)}
        </span>
        <span className="hidden pointer-coarse:inline">Use two fingers to move the map.</span>
        {far.length ? (
          <span title={far.map((o) => `${o.name}, ${o.detail}`).join("\n")}>
            {far.length === 1
              ? `${far[0]!.name} is out of view, ${far[0]!.where}.`
              : `${far.length} nodes are far out of view.`}
          </span>
        ) : null}
        {tilesFailed ? <span>The map images could not be loaded.</span> : null}
      </p>
    </section>
  );
}

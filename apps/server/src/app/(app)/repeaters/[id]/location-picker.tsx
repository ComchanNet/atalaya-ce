"use client";
import "leaflet/dist/leaflet.css";
import type * as Leaflet from "leaflet";
import { MapPin, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { chosenPoint, type Point } from "@/lib/map-point";
import type { MapTiles } from "@/lib/map-tiles";
import type { UnitSystem } from "@/lib/units";

/** What the picker needs from the server. */
export interface PickerMap {
  tiles: MapTiles;
  /** The viewer's unit system, for the scale. */
  units: UnitSystem;
  /** How far from the real spot to stay within, in the viewer's units: "0.5 mi". */
  nearby: string;
}

/** Shown when neither the repeater nor the device says where to start. */
const WORLD: Point = { lat: 20, lon: 0 };

/** Where the device is: being asked, or could not be told. */
type Locating = "asking" | "failed" | null;

/**
 * Sets a repeater's coordinates on a map that moves under a fixed pin. It opens at the coordinates in
 * the form, or else where the viewer's device is. The browser loads the map images from the tile
 * provider, only once this is open; the provider learns the viewer's address and the area shown.
 */
export function LocationPicker({
  name,
  value,
  map,
  onPick,
}: {
  name: string;
  /** The coordinates in the form, saved or not; null when none are set. */
  value: Point | null;
  map: PickerMap;
  onPick: (point: Point) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <Button type="button" variant="outline" size="sm">
          <MapPin aria-hidden />
          Set on a map
        </Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-[rgba(21,19,43,0.48)]" />
        <Dialog.Content
          aria-describedby="pick-help"
          className="fixed left-1/2 top-1/2 z-50 grid max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] max-w-[640px] -translate-x-1/2 -translate-y-1/2 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto rounded-[22px] bg-card p-5 shadow-dialog sm:p-6"
        >
          <div className="flex items-start justify-between gap-3">
            <Dialog.Title className="font-display text-2xl font-semibold tracking-[-0.01em] [overflow-wrap:anywhere]">
              Location of {name}
            </Dialog.Title>
            <Dialog.Close
              aria-label="Close"
              className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-border bg-card text-foreground-2"
            >
              <X className="size-4" aria-hidden />
            </Dialog.Close>
          </div>
          <Picker
            value={value}
            map={map}
            onPick={(p) => {
              onPick(p);
              setOpen(false);
            }}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The dialog's contents: mounted while it is open, so each opening starts over. */
function Picker({
  value,
  map: { tiles, units, nearby },
  onPick,
}: {
  value: Point | null;
  map: PickerMap;
  onPick: (point: Point) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [start] = useState(value);
  const [point, setPoint] = useState<Point | null>(value);
  const [locating, setLocating] = useState<Locating>(value ? null : "asking");
  const [tilesFailed, setTilesFailed] = useState(false);
  const { url, attribution } = tiles;

  useEffect(() => {
    let map: Leaflet.Map | undefined;
    let gone = false;
    // The point the pin marks. Kept apart from the map's center, which is a little off it once the
    // point is rounded, so that zooming never changes the coordinates.
    let pinned = start;

    // Leaflet needs a window, so it is loaded in the browser only.
    void import("leaflet").then((L) => {
      if (gone || !box.current) return;
      const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const m = L.map(box.current, {
        zoomControl: false,
        attributionControl: false,
        minZoom: 2,
        maxZoom: 19,
        // Zooming keeps the spot under the pin.
        scrollWheelZoom: "center",
        touchZoom: "center",
        doubleClickZoom: false,
        zoomAnimation: !still,
        fadeAnimation: !still,
        inertia: !still,
      });
      map = m;
      const first = start ?? WORLD;
      m.setView([first.lat, first.lon], start ? 15 : 2, { animate: false });
      L.control
        .scale({ position: "bottomleft", metric: units === "metric", imperial: units === "imperial" })
        .addTo(m);
      L.control.attribution({ prefix: false }).addTo(m);
      L.control.zoom({ position: "bottomright" }).addTo(m);
      L.tileLayer(url, {
        attribution,
        maxZoom: 19,
        // The provider sees which site shows its map (OpenStreetMap asks for this), not which page.
        referrerPolicy: "strict-origin-when-cross-origin",
      })
        .on("tileerror", () => setTilesFailed(true))
        .on("tileload", () => setTilesFailed(false))
        .addTo(m);

      const pin = (p: Point) => {
        pinned = p;
        setPoint(p);
      };
      let zooming = false;
      m.on("zoomstart", () => (zooming = true));
      m.on("zoomend", () => (zooming = false));
      m.on("move", () => {
        if (zooming) return;
        // A move of less than a pixel is a zoom's rounding, not someone moving the map.
        const center = m.getCenter();
        const from = pinned ?? WORLD;
        if (m.project(center).distanceTo(m.project([from.lat, from.lon])) < 1) return;
        setLocating(null);
        pin(chosenPoint(center.lat, center.lng));
      });
      // Dragging needs a steady hand: a click moves the map too.
      m.on("click", (e) => m.panTo(e.latlng, { animate: !still }));

      if (start) return;
      if (!navigator.geolocation) {
        setLocating("failed");
        return;
      }
      navigator.geolocation.getCurrentPosition(
        ({ coords }) => {
          // The map may have been moved while the browser asked.
          if (gone || pinned) return;
          setLocating(null);
          const here = chosenPoint(coords.latitude, coords.longitude);
          pin(here);
          m.setView([here.lat, here.lon], 14, { animate: false });
        },
        () => {
          if (!gone && !pinned) setLocating("failed");
        },
        { timeout: 15_000, maximumAge: 5 * 60_000 },
      );
    });
    return () => {
      gone = true;
      map?.remove();
    };
  }, [start, units, url, attribution]);

  return (
    <>
      <p id="pick-help" className="text-sm text-muted-foreground">
        Drag the map, or click a spot on it, until the pin marks the place.
      </p>
      <Alert variant="warning">
        For privacy, do not mark the exact spot: the repeater tells everyone on the mesh these coordinates.
        Choose a point within {nearby} of where it really is.
      </Alert>
      <div className="relative isolate h-[min(46dvh,380px)] min-h-52 w-full overflow-hidden rounded-[20px] border border-border bg-surface">
        <div
          ref={box}
          aria-label="Map: move it to set the location"
          role="group"
          className="at-map absolute inset-0"
        />
        {/* Its tip is the map's center. */}
        <svg
          width="32"
          height="40"
          viewBox="0 0 26 32"
          aria-hidden
          className="pointer-events-none absolute left-1/2 top-1/2 z-[1000] -translate-x-1/2 -translate-y-full drop-shadow-md"
        >
          <path
            d="M13 31s11-11.2 11-18.5A11 11 0 0 0 2 12.5C2 19.8 13 31 13 31z"
            fill="var(--color-primary)"
            stroke="white"
            strokeWidth="2"
          />
          <circle cx="13" cy="12.5" r="4" fill="white" />
        </svg>
      </div>
      {point ? (
        <p className="font-mono text-[13px]">
          {point.lat}, {point.lon}
        </p>
      ) : null}
      <div role="status" className="grid gap-1 text-[13px] text-muted-foreground empty:hidden">
        {locating === "asking" ? <span>Looking for your device&apos;s location…</span> : null}
        {locating === "failed" ? (
          <span>
            Your device&apos;s location is not available. Zoom in and move the map to the place instead.
          </span>
        ) : null}
        {tilesFailed ? <span>The map images could not be loaded.</span> : null}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Dialog.Close asChild>
          <Button type="button" variant="outline">
            Cancel
          </Button>
        </Dialog.Close>
        <Button type="button" disabled={!point} onClick={() => point && onPick(point)}>
          Use this location
        </Button>
      </div>
    </>
  );
}

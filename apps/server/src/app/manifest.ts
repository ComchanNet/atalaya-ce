import type { MetadataRoute } from "next";

/** Lets Atalaya be added to a phone's Home Screen, which iOS needs for push notifications. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Atalaya",
    short_name: "Atalaya",
    description: "Configuration and telemetry for LoRa mesh repeaters",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#ffffff",
    theme_color: "#6b46f2",
    icons: [
      { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}

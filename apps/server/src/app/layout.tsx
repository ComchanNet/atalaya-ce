import type { Metadata } from "next";
import { Inter, JetBrains_Mono, Space_Grotesk } from "next/font/google";
import { headers } from "next/headers";
import { getSession } from "@/server/auth/session";
import { db } from "@/server/db";
import { TimeZoneSync } from "@/components/time-zone-sync";
import { SIGNED_OUT_THEME, themeOf, type ThemePreference } from "@/server/theme";
import "./globals.css";

const inter = Inter({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-inter" });
const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  variable: "--font-space-grotesk",
});
const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-jetbrains-mono",
});

export const metadata: Metadata = {
  title: { default: "Atalaya", template: "%s · Atalaya" },
  description: "Configuration and telemetry for LoRa mesh repeaters",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Every page renders per request, so Next can put this request's CSP nonce on its scripts.
  await headers();
  const theme = await currentTheme();
  return (
    <html
      lang="en"
      data-theme={theme}
      className={`${inter.variable} ${spaceGrotesk.variable} ${jetbrainsMono.variable}`}
    >
      <body className="min-h-dvh">
        <TimeZoneSync />
        {children}
      </body>
    </html>
  );
}

/** The signed-in user's theme, set on <html> on the server so a dark page never flashes light. */
async function currentTheme(): Promise<ThemePreference> {
  try {
    const session = await getSession();
    return session ? await themeOf(db(), session.user.id) : SIGNED_OUT_THEME;
  } catch {
    // The page itself reports a database or session problem; the theme falls back quietly.
    return SIGNED_OUT_THEME;
  }
}

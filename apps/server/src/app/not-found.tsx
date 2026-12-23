import type { Metadata } from "next";
import NotFound from "./(app)/not-found";

export const metadata: Metadata = { title: "Not found" };

export default function UnknownAddress() {
  return (
    <main className="px-8">
      <NotFound />
    </main>
  );
}

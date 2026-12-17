import { Wordmark } from "@/components/logo";

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-8 bg-surface px-4 py-12">
      <Wordmark />
      <div className="w-full max-w-[420px] [&>div]:rounded-[22px] [&>div]:p-2 [&>div]:shadow-[0_18px_44px_rgba(21,19,43,0.08)]">
        {children}
      </div>
    </main>
  );
}

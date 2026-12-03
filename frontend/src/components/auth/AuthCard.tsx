import type { ReactNode } from 'react';

// The centred card of the sign-in and sign-in result pages, after the CLI
// authorization page. It renders outside the app's layout.
export function AuthCard({ title, children }: { title: ReactNode; children?: ReactNode }) {
  return (
    <main className="min-h-screen bg-background text-foreground flex items-center justify-center p-4">
      <div className="w-full max-w-md">
        <div className="text-center mb-8">
          <div className="text-3xl font-bold text-primary">◆ ProjectAchilles</div>
        </div>
        <div className="border border-border rounded-lg bg-card p-6 shadow-lg text-center space-y-4">
          <h1 className="text-lg font-semibold">{title}</h1>
          {children}
        </div>
      </div>
    </main>
  );
}

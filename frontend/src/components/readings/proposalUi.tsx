import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { reasonHint } from '@/components/readings/proposalWords';

/** `Dec 19, 10:32 AM` in the viewer's zone; the stored text when it is not a time. */
export function at(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** The server's own refusal when it gave one, else the fallback. */
export const errorText = (err: unknown, fallback: string): string => {
  const data = (err as { response?: { data?: { error?: unknown } } })?.response?.data;
  return typeof data?.error === 'string' ? data.error : fallback;
};

export function Segmented<T extends string>({ label, value, options, labels, onChange }: {
  label: string; value: T; options: readonly T[]; labels: Record<T, string>; onChange: (next: T) => void;
}) {
  return (
    <div role="group" aria-label={label} className="flex items-center gap-1 rounded-lg bg-secondary p-0.5">
      {options.map((option) => (
        <button
          key={option}
          type="button"
          aria-pressed={value === option}
          onClick={() => onChange(option)}
          className={cn(
            'rounded-md px-3 py-1 text-xs font-medium transition-colors',
            value === option ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {labels[option]}
        </button>
      ))}
    </div>
  );
}

/**
 * A written reason and the button it unlocks: the form of the two actions that
 * change what a run reads as (confirming a proposal, revoking an override).
 * The button stays off until the reason is long enough for the server, which
 * counts it again and decides.
 */
export function ReasonForm({ id, label, placeholder, action, min, max, busy, blocked = false, onSubmit }: {
  id: string; label: string; placeholder: string; action: string; min: number; max: number; busy: boolean;
  /** Another request of the same page is in flight: nothing is sent until it answers. */
  blocked?: boolean;
  onSubmit: (reason: string) => void;
}) {
  const [reason, setReason] = useState('');
  const written = reason.trim();
  const enough = written.length >= min;
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (enough && !busy && !blocked) onSubmit(written);
      }}
    >
      <label className="block text-xs text-muted-foreground" htmlFor={id}>{label}</label>
      <textarea
        id={id}
        value={reason}
        maxLength={max}
        rows={2}
        onChange={(e) => setReason(e.target.value)}
        placeholder={placeholder}
        aria-describedby={`${id}-hint`}
        className="w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground"
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="submit"
          disabled={busy || blocked || !enough}
          className="rounded-lg border border-border px-3 py-1.5 text-xs font-medium hover:bg-raised disabled:opacity-50"
        >
          {action}
        </button>
        {busy && <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
        <span id={`${id}-hint`} className="text-[11px] text-faint">{reasonHint(written.length, min)}</span>
      </div>
    </form>
  );
}

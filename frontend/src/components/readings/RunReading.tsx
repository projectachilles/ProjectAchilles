import { Fragment } from 'react';
import type { ReactNode } from 'react';
import type { RunReading as Reading, RunReadingCitedItem } from '@/services/api/runReadings';
import { cn } from '@/lib/utils';
import { useRunReading } from './useRunReading';

/** Says what the card is and is not, wherever it is shown. */
export const READING_NOTE = "A model's explanation of the run's evidence. It does not change the verdict or the score.";

const CITATION = /[[(]\s*E\d{1,4}(?:\s*[,;]\s*E\d{1,4})*\s*[\])]/gi;

/** The text with its citations (`[E3]`, `[E3, E5]`) set apart, each naming the item it points at on hover. */
export function withCitations(text: string, cited: RunReadingCitedItem[]): ReactNode[] {
  const titles = new Map(cited.map((c) => [c.id, c.title]));
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(CITATION)) {
    const start = m.index ?? 0;
    if (start > at) out.push(<Fragment key={`t${at}`}>{text.slice(at, start)}</Fragment>);
    const ids = m[0].toUpperCase().match(/E\d{1,4}/g) ?? [];
    out.push(
      <span
        key={`c${start}`}
        title={ids.map((id) => (titles.has(id) ? `${id}: ${titles.get(id)}` : id)).join('\n')}
        className="whitespace-nowrap font-mono text-[10px] text-faint"
      >
        [{ids.join(', ')}]
      </span>,
    );
    at = start + m[0].length;
  }
  if (at < text.length) out.push(<Fragment key={`t${at}`}>{text.slice(at)}</Fragment>);
  return out;
}

/** Shown when the reading concludes something the console's own check of the evidence did not support. */
export const UNSUPPORTED_NOTE = "The console's own check of the evidence does not support a conclusion of this reading. Go by the verdict.";

/** What the console decided about a cited alert from its times and its action: the reading's text cannot change it. */
export function alertFacts(item: RunReadingCitedItem): string | null {
  if (item.kind !== 'alert') return null;
  const facts = [item.in_run ? 'inside the run' : 'outside the run'];
  if (item.own_mitigation) facts.push("Achilles' own action");
  return facts.join(', ');
}

/** `Dec 19, 10:32 AM` in the viewer's zone; the stored text when it is not a time. */
function readAt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function Shell({ children, className, meta }: { children: ReactNode; className?: string; meta?: string }) {
  return (
    <section data-testid="run-reading" aria-label="Reading" className={cn('rounded-md border border-border bg-background p-2.5', className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
        <span className="text-[10px] uppercase tracking-wider text-faint" title={READING_NOTE}>Reading</span>
        {meta && <span className="font-mono text-[10px] text-faint">{meta}</span>}
      </div>
      {children}
    </section>
  );
}

function ReadingBody({ reading }: { reading: Extract<Reading, { state: 'read' }> }) {
  return (
    <>
      <p className="mt-1.5 whitespace-pre-line text-xs leading-relaxed text-muted">{withCitations(reading.text, reading.cited)}</p>
      {reading.unsupported && (
        <p data-testid="reading-unsupported" className="mt-1.5 text-[11px] text-warning">{UNSUPPORTED_NOTE}</p>
      )}
      {!reading.cause_established && (
        <p className="mt-1.5 text-[11px] text-warning">The model could not tell from the evidence why the run did not complete.</p>
      )}
      {reading.cited.length > 0 && (
        <ul aria-label="Evidence cited" className="mt-1.5 space-y-0.5 text-[11px] text-faint">
          {reading.cited.map((item) => (
            <li key={item.id} className="flex gap-1.5">
              <span className="shrink-0 font-mono">{item.id}</span>
              <span className="min-w-0 break-words">
                {item.title}
                {alertFacts(item) && (
                  <span data-testid="cited-alert-facts" className={cn('ml-1.5 whitespace-nowrap', !item.in_run || item.own_mitigation ? 'text-warning' : undefined)}>
                    · {alertFacts(item)}
                  </span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-1.5 text-[11px] text-faint">{READING_NOTE}</p>
    </>
  );
}

/**
 * A model's reading of one run, beside the verdict by rule: the explanation
 * only. Nothing for a run with no task, with no reading, on a server without
 * readings, or for a user who may not read them.
 */
export function RunReading({ taskId, refreshKey, className }: {
  taskId: string | null | undefined;
  /** Something that changes with the run (its status): the reading is asked for again when it does. */
  refreshKey?: string | number | null;
  className?: string;
}) {
  const answer = useRunReading(taskId, refreshKey);
  if (answer.state === 'none' || answer.state === 'loading') return null;

  if (answer.state === 'error') {
    return (
      <p data-testid="run-reading" role="status" className={cn('text-xs text-faint', className)}>
        The reading could not be loaded.
      </p>
    );
  }

  const { reading } = answer;
  if (reading.state === 'waiting') {
    return (
      <Shell className={className}>
        <p className="mt-1.5 text-xs text-faint">No reading yet. One is on its way.</p>
      </Shell>
    );
  }
  const meta = `written by a model · ${reading.model} · ${readAt(reading.read_at)}`;
  if (reading.state === 'refused') {
    return (
      <Shell className={className} meta={meta}>
        <p className="mt-1.5 text-xs text-faint">The model declined to read this run. The verdict is not affected.</p>
      </Shell>
    );
  }
  return (
    <Shell className={className} meta={meta}>
      <ReadingBody reading={reading} />
    </Shell>
  );
}

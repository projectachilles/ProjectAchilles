// The words that go with a reading wherever it is shown: the card in the
// console and the execution report. They are what stops the model's prose
// being taken for the verdict, so both places read them from here.
import type { RunReadingCitedItem } from '@/services/api/runReadings';

/** Says what a reading is and is not. */
export const READING_NOTE = "A model's explanation of the run's evidence. It does not change the verdict or the score.";

/** Shown when the reading concludes something the console's own check of the evidence did not support. */
export const UNSUPPORTED_NOTE = "The console's own check of the evidence does not support a conclusion of this reading. Go by the verdict.";

/** Shown when the reading says it could not establish why the run ended as it did. */
export const CAUSE_NOT_ESTABLISHED_NOTE = 'The model could not tell from the evidence why the run did not complete.';

/** What the console decided about a cited alert from its times and its action: the reading's text cannot change it. */
export function alertFacts(item: RunReadingCitedItem): string | null {
  if (item.kind !== 'alert') return null;
  const facts = [item.in_run ? 'inside the run' : 'outside the run'];
  if (item.own_mitigation) facts.push("Achilles' own action");
  return facts.join(', ');
}

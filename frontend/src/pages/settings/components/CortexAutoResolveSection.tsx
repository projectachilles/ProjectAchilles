// Cortex XDR auto-resolve section for the Cortex XDR integration card. Closes
// alerts that name their Achilles test as security testing, and nothing else.

import { cortexApi, type CortexAutoMode, type CortexPermissionMode } from '@/services/api/cortex';
import { EdrAutoResolveSection } from './EdrAutoResolveSection';

/** Only the endpoint agent's alerts can say that something was prevented. */
const SOURCE_LABELS = { agent: 'Endpoint agent', other: 'Other source' };

interface SectionProps {
  /** Permission mode as saved on the server (not the unsaved form value). */
  permissionMode: CortexPermissionMode;
  revision?: number;
  onModeChange?: (mode: CortexAutoMode) => void;
}

export function CortexAutoResolveSection({ permissionMode, revision, onModeChange }: SectionProps) {
  return (
    <EdrAutoResolveSection
      api={cortexApi}
      permissionMode={permissionMode}
      revision={revision}
      onModeChange={onModeChange}
      name="cortex-auto-resolve-mode"
      description={(
        <>
          Closes new alerts that name their Achilles test in their own files, in Cortex XDR, as{' '}
          <span className="font-mono">resolved_security_testing</span> with a comment naming the test. Other alerts of a test
          stay open for a person: those matched only by a folder or the name of the test's bundle, those an analyst already
          took, some that arrive late, after the test's result already has its evidence, and those older than 30 days. It
          changes nothing else in Cortex XDR and never touches test results. A receipt that says “not confirmed” needs a look in Cortex XDR: the answer to the
          change was unclear, and Achilles doesn't send it again.
        </>
      )}
      modeDescriptions={{
        disabled: 'Nothing is resolved. Default.',
        dry_run: 'Log and record what would be resolved, without changing anything in Cortex XDR.',
        enabled: 'In Cortex XDR, resolve new alerts that name their test.',
      }}
      roleNotice="The API key's role must allow changing alerts. If Cortex XDR refuses a change, the pass stops and a later one tries again."
      sourceLabels={SOURCE_LABELS}
    />
  );
}

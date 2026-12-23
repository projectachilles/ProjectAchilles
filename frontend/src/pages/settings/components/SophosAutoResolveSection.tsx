// Sophos auto-resolve section for the Sophos integration card. Acknowledges
// matched alerts and resolves matched XDR detections as benign security
// testing; never mitigates or touches test docs.

import { sophosApi, type SophosPermissionMode } from '@/services/api/sophos';
import { EdrAutoResolveSection } from './EdrAutoResolveSection';

const SOURCE_LABELS = { alert: 'Alert', xdr_detection: 'XDR detection', siem_event: 'SIEM event' };

interface SectionProps {
  /** Permission mode as saved on the server (not the unsaved form value). */
  permissionMode: SophosPermissionMode;
}

export function SophosAutoResolveSection({ permissionMode }: SectionProps) {
  return (
    <EdrAutoResolveSection
      api={sophosApi}
      permissionMode={permissionMode}
      name="sophos-auto-resolve-mode"
      description={(
        <>
          For alerts and XDR detections that name an Achilles test in their own files, Achilles acknowledges the alert in
          Sophos Central and resolves the detection as <span className="font-mono">TRUE_POSITIVE_BENIGN</span>, with a note naming the test. It does not
          isolate, scan, clean or remediate anything, and never touches test results. An alert matched only by the name of the
          test's bundle stays open.
        </>
      )}
      modeDescriptions={{
        disabled: 'Nothing is resolved. Default.',
        dry_run: 'Log and record what would be resolved without calling Sophos Central.',
        enabled: 'In Sophos Central, acknowledge alerts and resolve XDR detections that name their test.',
      }}
      roleNotice="The API credential's role must allow acknowledging alerts and updating detections. If Sophos returns 401/403, the pass stops until the role is fixed."
      sourceLabels={SOURCE_LABELS}
    />
  );
}

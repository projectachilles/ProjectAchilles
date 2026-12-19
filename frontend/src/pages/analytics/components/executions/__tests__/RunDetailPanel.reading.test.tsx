import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { EnrichedTestExecution } from '@/services/api/analytics';

// Which task the run detail asks a reading for. The card itself is tested in
// components/readings.

vi.mock('@/components/readings/RunReading', () => ({
  RunReading: ({ taskId }: { taskId: string | null | undefined }) => <div data-testid="reading-stub" data-task={taskId ?? ''} />,
}));

const { RunDetailPanel } = await import('../RunDetailPanel');
const { emptyEndpointAlerts } = await import('../detailParts');
type Row = ComponentProps<typeof RunDetailPanel>['row'];

const BUNDLE = '7659eeba-f315-440e-9882-4aa015d68b27';
const exec = (over: Partial<EnrichedTestExecution> = {}): EnrichedTestExecution => ({
  test_uuid: 'c0ffee00-0000-4000-8000-000000000001', test_name: 'A test', hostname: 'LT8801', is_protected: false, org: 'o',
  timestamp: '2026-10-12T12:47:49Z', error_code: 101, error_name: 'Unprotected', category: 'intel-driven', ...over,
});
const stage = (n: number, over: Partial<EnrichedTestExecution> = {}) => exec({
  test_uuid: `${BUNDLE}::T${n}`, test_name: `Stage ${n}`, is_bundle_control: true, bundle_id: BUNDLE, bundle_name: 'A chain',
  control_id: `T${n}`, control_validator: `Stage ${n}`, ...over,
});
const bundle = (controls: EnrichedTestExecution[], category: string): Row => ({
  type: 'bundle', key: `bundle::${BUNDLE}::LT8801`, bundle_id: BUNDLE, bundle_name: 'A chain', hostname: 'LT8801',
  timestamp: '2026-10-12T12:47:49Z', controls, protectedCount: 0, unprotectedCount: controls.length, totalCount: controls.length, category,
} as Row);

function show(row: Row) {
  render(
    <RunDetailPanel
      row={row}
      defenderConfigured={false}
      endpointAlerts={emptyEndpointAlerts()}
      descriptionMap={new Map()}
      descriptionLoadingKey={null}
      alertsMap={new Map()}
      alertsLoading={new Set()}
      stageAlertsCacheKey={(e) => e.test_uuid}
      getAcceptanceForExec={() => undefined}
      riskEnabled
      archiveEnabled={false}
      onRequestAcceptRisk={vi.fn()}
      onRequestRevoke={vi.fn()}
      onRequestArchive={vi.fn()}
      onOpenInfo={vi.fn()}
      expandedControlIndex={null}
      onToggleControl={vi.fn()}
    />,
  );
  return screen.getByTestId('reading-stub').getAttribute('data-task');
}

describe('the reading of the run shown', () => {
  it('asks for the task of a standalone result', () => {
    expect(show({ type: 'standalone', key: 'k', execution: exec({ task_id: 'task-7' }) })).toBe('task-7');
  });

  it('asks once for a multi-stage run, by the task its stages share', () => {
    expect(show(bundle([stage(1, { task_id: 'task-9' }), stage(2, { task_id: 'task-9' })], 'intel-driven'))).toBe('task-9');
    expect(screen.getAllByTestId('reading-stub')).toHaveLength(1);
  });

  it('asks for none for a cyber-hygiene bundle, which is never read', () => {
    expect(show(bundle([stage(1, { task_id: 'task-9', category: 'cyber-hygiene' })], 'cyber-hygiene'))).toBe('');
  });

  it('asks for none for a result with no task id (an older server)', () => {
    expect(show({ type: 'standalone', key: 'k', execution: exec() })).toBe('');
  });
});

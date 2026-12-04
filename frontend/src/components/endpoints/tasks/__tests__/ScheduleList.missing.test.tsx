import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Schedule } from '@/types/agent';

const state = vi.hoisted(() => ({ missing: null as ReadonlySet<string> | null }));
vi.mock('@/hooks/useMissingTests', () => ({ useMissingTests: () => ({ missing: state.missing }) }));

import ScheduleList from '../ScheduleList';

const schedule = (id: string, testUuid: string): Schedule => ({
  id, name: `Run ${id}`, agent_ids: ['a1'], org_id: 'default', test_uuid: testUuid, test_name: 'T',
  binary_name: 't.exe', execution_timeout: 300, priority: 1,
  metadata: { category: '', subcategory: '', techniques: [], tactics: [], threat_actor: '', target: [], complexity: '', tags: [], score: null, integrations: [] },
  schedule_type: 'daily', schedule_config: { time: '09:00' }, timezone: 'UTC',
  next_run_at: null, last_run_at: null, status: 'active', created_by: 'u1', created_at: '', updated_at: '',
});

describe('ScheduleList missing marks', () => {
  it('marks a schedule whose test is missing, and only that one', () => {
    state.missing = new Set(['gone']);
    render(<ScheduleList schedules={[schedule('s1', 'gone'), schedule('s2', 'here')]} />);
    const marks = screen.getAllByText('Not in the library');
    expect(marks).toHaveLength(1);
    expect(marks[0]).toHaveAttribute('title', expect.stringContaining('No library source has this test any more'));
  });

  it('shows no mark while the report is loading or failed', () => {
    state.missing = null;
    render(<ScheduleList schedules={[schedule('s1', 'gone')]} />);
    expect(screen.queryByText('Not in the library')).toBeNull();
  });
});

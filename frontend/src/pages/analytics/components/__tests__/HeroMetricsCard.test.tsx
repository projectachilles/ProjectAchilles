import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import HeroMetricsCard from '../HeroMetricsCard';

function ledgerRow(label: string): HTMLElement {
  // Each ledger row is "label ... value"; scope value lookups to the row.
  const el = screen.getByText(label).parentElement;
  if (!el) throw new Error(`row for ${label} not found`);
  return el;
}

describe('HeroMetricsCard (Defense ledger)', () => {
  describe('"Confirmed by a person" row', () => {
    it('says how many overrides are in effect on the window\'s results, and what that means on hover', () => {
      render(<HeroMetricsCard defenseScore={80} pairCount={10} uniqueEndpoints={3} executedTests={4} confirmed={{ overrides: 3, setAside: 1 }} />);
      const row = screen.getByTestId('score-confirmed');
      expect(row).toHaveTextContent('Confirmed by a person');
      expect(within(row).getByText('3 runs · 1 lowered')).toBeInTheDocument();
      expect(row).toHaveAttribute('title', '3 runs in this period read as they do because a person confirmed them (1 lowered the result). Analytics lists them on its Proposals or Overrides tab.');
    });

    it('is not drawn at all when there is none', () => {
      const { unmount } = render(<HeroMetricsCard defenseScore={80} pairCount={10} uniqueEndpoints={3} executedTests={4} />);
      expect(screen.queryByTestId('score-confirmed')).toBeNull();
      expect(screen.queryByText(/confirmed by a person/i)).toBeNull();
      unmount();
      render(<HeroMetricsCard defenseScore={80} pairCount={10} uniqueEndpoints={3} executedTests={4} confirmed={{ overrides: 0, setAside: 0 }} />);
      expect(screen.queryByTestId('score-confirmed')).toBeNull();
    });
  });

  describe('"Inconclusive" row', () => {
    it('is the share of test x endpoint pairs with no conclusive result yet', () => {
      // 15 scored pairs + 4 pairs whose tests were blocked before they ran.
      render(<HeroMetricsCard defenseScore={53.3} pairCount={15} noConclusiveCount={4} uniqueEndpoints={19} executedTests={2} />);
      expect(within(ledgerRow('Inconclusive')).getByText('21.1%')).toBeInTheDocument();
    });

    it('shows a dash when every pair has a verdict, or the count is unavailable', () => {
      const { unmount } = render(<HeroMetricsCard defenseScore={90} pairCount={10} noConclusiveCount={0} uniqueEndpoints={1} executedTests={1} />);
      expect(within(ledgerRow('Inconclusive')).getByText('—')).toBeInTheDocument();
      unmount();
      render(<HeroMetricsCard defenseScore={90} pairCount={10} uniqueEndpoints={1} executedTests={1} />);
      expect(within(ledgerRow('Inconclusive')).getByText('—')).toBeInTheDocument();
    });
  });

  describe('"Actual" row (pre-risk-acceptance score)', () => {
    it('REGRESSION: shows rawScore (without RA exclusion), not realScore (EDR-only with RA)', () => {
      // Reproduces a bug shape seen on a customer tenant: defenseScore == realScore (no Defender boost)
      // but rawScore is meaningfully different because risk acceptance excluded
      // unprotected docs. The Actual row must reflect rawScore, the un-filtered score.
      render(
        <HeroMetricsCard
          defenseScore={54.5}
          realScore={54.5}
          rawScore={53.0}
          riskAcceptedCount={44}
          uniqueEndpoints={17}
          executedTests={72}
        />,
      );

      expect(within(ledgerRow('Actual')).getByText('53.0%')).toBeInTheDocument();
      expect(within(ledgerRow('Risk-accepted')).getByText('44 excluded')).toBeInTheDocument();
      // The 54.5 headline appears once (the ring) — not also in the Actual row
      expect(screen.getAllByText('54.5%')).toHaveLength(1);
    });

    it('shows a dash when no risk acceptances are active (no misleading duplicate)', () => {
      render(
        <HeroMetricsCard
          defenseScore={75.0}
          realScore={70.0}
          rawScore={75.0}
          riskAcceptedCount={0}
          uniqueEndpoints={5}
          executedTests={20}
        />,
      );

      expect(within(ledgerRow('Actual')).getByText('—')).toBeInTheDocument();
      expect(within(ledgerRow('Risk-accepted')).getByText('none')).toBeInTheDocument();
    });

    it('shows a dash when rawScore is missing', () => {
      render(
        <HeroMetricsCard
          defenseScore={80.0}
          riskAcceptedCount={5}
          uniqueEndpoints={3}
          executedTests={10}
        />,
      );
      expect(within(ledgerRow('Actual')).getByText('—')).toBeInTheDocument();
    });
  });

  describe('"EDR-only" row', () => {
    it('shows EDR-only when realScore differs from defenseScore (Defender boost active)', () => {
      render(
        <HeroMetricsCard
          defenseScore={88.0}
          realScore={75.0}
          rawScore={88.0}
          uniqueEndpoints={10}
          executedTests={50}
        />,
      );
      expect(within(ledgerRow('EDR-only')).getByText('75.0%')).toBeInTheDocument();
    });

    it('shows a dash when realScore equals defenseScore (no Defender boost)', () => {
      render(
        <HeroMetricsCard
          defenseScore={54.5}
          realScore={54.5}
          rawScore={53.0}
          riskAcceptedCount={44}
          uniqueEndpoints={17}
          executedTests={72}
        />,
      );
      expect(within(ledgerRow('EDR-only')).getByText('—')).toBeInTheDocument();
    });
  });

  describe('loading state', () => {
    it('renders skeletons (not a spinner) while loading', () => {
      const { container } = render(
        <HeroMetricsCard loading defenseScore={0} uniqueEndpoints={0} executedTests={0} />,
      );
      expect(container.querySelectorAll('[data-testid="skeleton"]').length).toBeGreaterThan(0);
      expect(container.querySelector('.animate-spin')).toBeNull();
    });
  });

  describe('headline and fleet facts', () => {
    it('shows the defense score, stats, and compacted results count', () => {
      render(
        <HeroMetricsCard
          defenseScore={92.3}
          uniqueEndpoints={42}
          executedTests={123}
          totalResults={17055}
          windowLabel="90d window"
        />,
      );
      expect(screen.getByText('92.3%')).toBeInTheDocument();
      expect(screen.getByText('42')).toBeInTheDocument();
      expect(screen.getByText('123')).toBeInTheDocument();
      expect(screen.getByText('17k')).toBeInTheDocument();
      expect(screen.getByText('90d window')).toBeInTheDocument();
    });

    it('renders em-dash placeholders when defenseScore is null', () => {
      render(
        <HeroMetricsCard
          defenseScore={null}
          uniqueEndpoints={0}
          executedTests={0}
        />,
      );
      expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    });
  });

  describe('latest-result posture', () => {
    it('shows "8,678 pairs" in the footer (PAIRS replaces RESULTS) and in the caption', () => {
      render(
        <HeroMetricsCard
          defenseScore={72.4}
          pairCount={8678}
          delta={-2.5}
          totalResults={17055}
          windowLabel="90d"
          uniqueEndpoints={42}
          executedTests={123}
        />,
      );
      expect(screen.getByText('Pairs')).toBeInTheDocument();
      expect(screen.queryByText('Results')).toBeNull();
      expect(screen.getByText('8,678')).toBeInTheDocument();
      expect(screen.queryByText('17k')).toBeNull();
      expect(screen.getByText('8,678 pairs · −2.5 pts over 90d')).toBeInTheDocument();
    });

    it('low sample renders the ring muted with "n=3 · not enough data"', () => {
      const { container } = render(
        <HeroMetricsCard defenseScore={100} pairCount={3} uniqueEndpoints={1} executedTests={3} windowLabel="7d" />,
      );
      expect(screen.getByText('n=3 · not enough data')).toBeInTheDocument();
      const ring = container.querySelector('svg')?.parentElement;
      expect(ring?.className).toContain('text-muted');
      expect(ring?.className).not.toContain('text-accent');
    });

    it('renders "last 365d" for the all-time window', () => {
      render(
        <HeroMetricsCard defenseScore={80} pairCount={50} windowLabel="last 365d" uniqueEndpoints={1} executedTests={3} />,
      );
      expect(screen.getByText('last 365d')).toBeInTheDocument();
    });

    it('puts the posture help text on the score', () => {
      render(<HeroMetricsCard defenseScore={80} pairCount={50} uniqueEndpoints={1} executedTests={3} />);
      expect(screen.getByTitle(/most recent result in the selected window/)).toBeInTheDocument();
    });

    it('keeps the Results footer when no pairCount is provided', () => {
      render(<HeroMetricsCard defenseScore={80} totalResults={500} uniqueEndpoints={1} executedTests={3} />);
      expect(screen.getByText('Results')).toBeInTheDocument();
    });

    it('EDR-only compares against the tile score, not the trend-derived ring score', () => {
      render(
        <HeroMetricsCard
          defenseScore={70}
          tileScore={60}
          realScore={60}
          pairCount={50}
          uniqueEndpoints={1}
          executedTests={3}
        />,
      );
      expect(within(ledgerRow('EDR-only')).getByText('—')).toBeInTheDocument();
    });
  });
});

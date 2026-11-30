import { within } from '@testing-library/react';
import { vi } from 'vitest';
import type { FundingView } from '@streaming-monorepo/web2-admin-common';

import type { FundingWizardRequest, WizardRunProps } from '../components/funding/wizard';
import { xbzz } from './fundingFixtures';
import { renderWithProviders } from './helpers';

/**
 * Draws the operation a funding wizard request runs, as the wizard draws it once the nodes hold what they need, with
 * what it tells the wizard spied on. Answers the queries within it, and the two spies.
 */
export function drawRun(request: FundingWizardRequest) {
  const onShort = vi.fn<WizardRunProps['onShort']>();
  const onStep = vi.fn<WizardRunProps['onStep']>();
  const { container } = renderWithProviders(<>{request.run({ onShort, onStep })}</>);
  return Object.assign(within(container), { onShort, onStep });
}

/** The view with the main stage's uploader holding 100 xBZZ: enough for any operation the tests ask for. */
export function fundedStage(view: FundingView): FundingView {
  const [stage, ...rest] = view.stages;
  if (!stage) return view;
  const [uploader, ...others] = stage.nodes;
  if (!uploader) return view;
  return { ...view, stages: [{ ...stage, nodes: [{ ...uploader, xbzzPlur: xbzz('100') }, ...others] }, ...rest] };
}

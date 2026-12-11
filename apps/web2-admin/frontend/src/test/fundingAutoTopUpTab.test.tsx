import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { AutoTopUpView } from '@streaming-monorepo/web2-admin-common';

import { CHEQUEBOOK_WARNING_EMPTY, XDAI_WARNING_EMPTY } from '../components/funding/autoTopUp';
import { formatAgo, formatDateTime } from '../dateUtil';
import { shortHex } from '../format';
import { FundingPage } from '../pages/FundingPage';
import { BATCH, makeAutoTopUpView, makeChannelStatus, makeMark, makeView, xbzz } from './fundingFixtures';
import { jsonError, jsonOk, mockFetch, renderWithProviders, type Route } from './helpers';

const AUTO = '/api/funding/auto-top-up';
const SETTINGS = '/api/funding/auto-top-up/settings';
const JOB_WALLET = '/api/funding/auto-top-up/jobs/wallet';
const MARKS = '/api/funding/auto-top-up/marks';
const RUN = '/api/funding/auto-top-up/run';

/** The Funding view and the Auto top-up view, from a getter a test can change, and the writes a test answers. */
function serve(auto: () => AutoTopUpView, writes: Route[] = []) {
  return mockFetch([
    { path: '/api/funding', respond: () => jsonOk(makeView()) },
    { path: AUTO, respond: () => jsonOk(auto()) },
    ...writes,
  ]);
}

async function openTab() {
  renderWithProviders(<FundingPage />);
  fireEvent.click(screen.getByRole('tab', { name: 'Auto top-up' }));
  await screen.findByRole('heading', { name: 'Where things stand' });
}

const section = (name: string) =>
  within(screen.getByRole('heading', { name }).closest('[data-section]') as HTMLElement);
const field = (name: string) => screen.getByRole('textbox', { name });
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });

/** The bodies the page sent to `path` with PUT, in order. */
const bodiesOf = (fetchMock: ReturnType<typeof mockFetch>, path: string) =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url) === path && init?.method === 'PUT')
    .map(([, init]) => JSON.parse(String(init?.body)) as unknown);

describe('the Auto top-up tab', () => {
  it('is the fourth tab of the Funding page', async () => {
    serve(() => makeAutoTopUpView());
    renderWithProviders(<FundingPage />);
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Balance',
      'Stamps',
      'Chequebooks',
      'Auto top-up',
      'History',
    ]);
    await screen.findByText(/^Balances as the manager read them/);
  });

  it('shows the monthly estimate beside the brand wallet, the ceiling in force and what was sent today', async () => {
    serve(() => makeAutoTopUpView({ sentTodayPlur: xbzz('0.25') }));
    await openTab();

    const stand = section('Where things stand');
    await waitFor(() => expect(stand.getByText('Monthly estimate').nextSibling).toHaveTextContent('3.00 xBZZ'));
    expect(stand.getByText('Brand wallet').nextSibling).toHaveTextContent('12.50 xBZZ · 1.50 xDAI');
    expect(stand.getByText('Daily ceiling in force').nextSibling).toHaveTextContent(
      '1.50 xBZZ, half the monthly estimate',
    );
    expect(stand.getByText('Sent in the last 24 hours').nextSibling).toHaveTextContent('0.25 xBZZ');
  });

  it('lists the top-ups coming up and the warnings that stand', async () => {
    serve(() =>
      makeAutoTopUpView({
        stamps: [
          makeMark({
            batchId: BATCH.rung,
            nodeId: 'stage-2:360p',
            nodeLabel: 'pool-360p',
            coming: {
              due: false,
              dueAt: '2026-10-06T08:00:00.000Z',
              ttlSeconds: 2 * 86_400 + 5 * 3600,
              days: 7,
              costPlur: xbzz('0.304'),
              costWithMarginPlur: xbzz('0.335'),
              sendPlur: xbzz('0.2'),
              gasSend: true,
              alertedAt: '2026-10-05T08:00:00.000Z',
              sendAt: '2026-10-06T09:00:00.000Z',
            },
          }),
        ],
        warnings: [
          {
            kind: 'wallet_xdai',
            batchId: null,
            nodeId: null,
            nodeLabel: null,
            since: '2026-10-05T07:00:00.000Z',
            message:
              'Brand wallet low on xDAI\n0.05 xDAI left (warning at 0.10). Without it no node can be funded.\nSend xDAI to 0x1111111111111111111111111111111111111111 on Gnosis Chain.',
            notifiedAt: null,
          },
        ],
      }),
    );
    await openTab();

    const coming = within(await screen.findByRole('table', { name: 'Top-ups coming up' }));
    const row = within(coming.getByText('pool-360p').closest('tr') as HTMLElement);
    expect(row.getByText(formatDateTime('2026-10-06T08:00:00.000Z'))).toBeInTheDocument();
    expect(row.getByText(shortHex(BATCH.rung))).toHaveAttribute('title', BATCH.rung);
    expect(row.getByRole('button', { name: 'copy batch id' })).toBeInTheDocument();
    expect(coming.getByRole('columnheader', { name: 'Time Left (Current)' })).toBeInTheDocument();
    expect(coming.queryByRole('columnheader', { name: 'Days' })).not.toBeInTheDocument();
    expect(row.getByText('2 days 5 h')).toBeInTheDocument();
    expect(row.queryByText('7 days')).not.toBeInTheDocument();
    expect(row.getByText('0.30 xBZZ')).toBeInTheDocument();
    expect(row.getByText('0.34 xBZZ')).toBeInTheDocument();
    expect(row.getByText('0.20 xBZZ and gas')).toBeInTheDocument();
    expect(row.getByText(`Alerted ${formatDateTime('2026-10-05T08:00:00.000Z')}`)).toBeInTheDocument();
    expect(row.getByText(`Sent from ${formatDateTime('2026-10-06T09:00:00.000Z')}`)).toBeInTheDocument();
    const message = screen.getByText(/^Brand wallet low on xDAI 0\.05 xDAI left \(warning at 0\.10\)\./);
    expect(message.textContent).toBe(
      'Brand wallet low on xDAI\n0.05 xDAI left (warning at 0.10). Without it no node can be funded.\nSend xDAI to 0x1111111111111111111111111111111111111111 on Gnosis Chain.',
    );
    expect(message).toHaveStyle({ whiteSpace: 'pre-line' });
    expect(
      screen.getByText(`Since ${formatDateTime('2026-10-05T07:00:00.000Z')}, not notified yet.`),
    ).toBeInTheDocument();
  });

  it("shows a low chequebook's warning with its node, and no Disable button", async () => {
    serve(() =>
      makeAutoTopUpView({
        warnings: [
          {
            kind: 'chequebook_low',
            batchId: null,
            nodeId: 'catalogue:bee',
            nodeLabel: 'Catalogue node',
            since: '2026-10-05T07:00:00.000Z',
            message: 'The chequebook of Catalogue node holds 0.40 xBZZ it can pay out.',
            notifiedAt: '2026-10-05T07:00:00.000Z',
          },
          {
            kind: 'chequebook_low',
            batchId: null,
            nodeId: 'stage-9:gone',
            nodeLabel: null,
            since: '2026-10-05T07:10:00.000Z',
            message: 'The chequebook of an old node holds 0.10 xBZZ it can pay out.',
            notifiedAt: null,
          },
        ],
      }),
    );
    await openTab();

    const warningOf = (message: string) => within(screen.getByText(message).closest('[role="alert"]') as HTMLElement);
    await screen.findByText('The chequebook of Catalogue node holds 0.40 xBZZ it can pay out.');
    const listed = warningOf('The chequebook of Catalogue node holds 0.40 xBZZ it can pay out.');
    expect(listed.getByText('Node Catalogue node (catalogue:bee)')).toBeInTheDocument();
    expect(listed.queryByRole('button')).toBeNull();
    const gone = warningOf('The chequebook of an old node holds 0.10 xBZZ it can pay out.');
    expect(gone.getByText('Node stage-9:gone')).toBeInTheDocument();
    expect(
      gone.getByText(`Since ${formatDateTime('2026-10-05T07:10:00.000Z')}, not notified yet.`),
    ).toBeInTheDocument();
  });

  it('says when nothing is coming up and no warning stands', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();
    expect(await screen.findByText('No top-ups coming up.')).toBeInTheDocument();
    expect(screen.getByText('No warnings.')).toBeInTheDocument();
  });

  it('offers Disable auto top-up on each warning about a marked stamp, which takes its mark off', async () => {
    const expired = makeMark({ batchId: BATCH.catalogue, nodeId: 'catalogue:bee', nodeLabel: 'the catalogue node' });
    const failed = makeMark({ batchId: BATCH.rung, nodeId: 'stage-2:360p', nodeLabel: 'pool-360p' });
    let auto = makeAutoTopUpView({
      stamps: [expired, failed],
      warnings: [
        {
          kind: 'stamp_expired',
          batchId: BATCH.catalogue,
          nodeId: null,
          nodeLabel: null,
          since: '2026-10-05T07:00:00.000Z',
          message: 'The catalogue batch expired.',
          notifiedAt: '2026-10-05T07:00:00.000Z',
        },
        {
          kind: 'topup_failed',
          batchId: BATCH.rung,
          nodeId: null,
          nodeLabel: null,
          since: '2026-10-05T07:10:00.000Z',
          message: 'The 360p batch could not be topped up.',
          notifiedAt: null,
        },
        {
          kind: 'wallet_xdai',
          batchId: null,
          nodeId: null,
          nodeLabel: null,
          since: '2026-10-05T07:20:00.000Z',
          message: 'The brand wallet holds 0.05 xDAI.',
          notifiedAt: null,
        },
      ],
    });
    const fetchMock = serve(
      () => auto,
      [
        {
          path: MARKS,
          method: 'PUT',
          respond: () => {
            auto = {
              ...auto,
              stamps: [failed],
              warnings: auto.warnings.filter((warning) => warning.batchId !== BATCH.catalogue),
            };
            return jsonOk(auto);
          },
        },
      ],
    );
    await openTab();

    const warningOf = (message: string) => within(screen.getByText(message).closest('[role="alert"]') as HTMLElement);
    await screen.findByText('The catalogue batch expired.');
    const disable = { name: 'Disable auto top-up for this stamp' };
    expect(warningOf('The catalogue batch expired.').getByRole('button', disable)).toBeEnabled();
    expect(warningOf('The 360p batch could not be topped up.').getByRole('button', disable)).toBeEnabled();
    expect(warningOf('The brand wallet holds 0.05 xDAI.').queryByRole('button')).toBeNull();
    const button = warningOf('The catalogue batch expired.').getByRole('button', disable);
    expect(button.closest('.MuiAlert-message'), 'under the words, not in the corner').not.toBeNull();
    expect(button).toHaveClass('MuiButton-outlined');

    fireEvent.click(warningOf('The catalogue batch expired.').getByRole('button', disable));
    await waitFor(() => expect(screen.queryByText('The catalogue batch expired.')).toBeNull());
    expect(bodiesOf(fetchMock, MARKS)).toEqual([
      { marked: false, items: [{ nodeId: 'catalogue:bee', batchId: BATCH.catalogue }] },
    ]);
    expect(screen.getByText('The 360p batch could not be topped up.')).toBeInTheDocument();
  });

  it('says why auto top-up could not be disabled for a stamp, and keeps its warning', async () => {
    serve(
      () =>
        makeAutoTopUpView({
          stamps: [makeMark({ batchId: BATCH.catalogue, nodeId: 'catalogue:bee' })],
          warnings: [
            {
              kind: 'stamp_expired',
              batchId: BATCH.catalogue,
              nodeId: null,
              nodeLabel: null,
              since: '2026-10-05T07:00:00.000Z',
              message: 'The catalogue batch expired.',
              notifiedAt: null,
            },
          ],
        }),
      [
        {
          path: MARKS,
          method: 'PUT',
          respond: () => jsonError(500, { error: 'internal', message: 'The database did not answer.' }),
        },
      ],
    );
    await openTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Disable auto top-up for this stamp' }));
    expect(await screen.findByText('The database did not answer.')).toBeInTheDocument();
    expect(screen.getByText('The catalogue batch expired.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disable auto top-up for this stamp' })).toBeEnabled();
  });

  it('says how each notification channel stands, with a link to the Notifications page', async () => {
    let auto = makeAutoTopUpView({
      notifications: [
        makeChannelStatus({ kind: 'email', saved: true, enabled: true, lastSentAt: '2026-10-04T08:00:00.000Z' }),
        makeChannelStatus({
          kind: 'slack',
          saved: true,
          enabled: true,
          lastError: 'Slack answered 404: no_service.',
          lastErrorAt: '2026-10-05T09:50:00.000Z',
          waiting: 2,
        }),
        makeChannelStatus({ kind: 'telegram', saved: true, enabled: false }),
      ],
    });
    serve(() => auto);
    await openTab();

    const stand = section('Where things stand');
    expect(
      await stand.findByText(`Email: on, last sent ${formatAgo('2026-10-04T08:00:00.000Z')}.`),
    ).toBeInTheDocument();
    expect(stand.getByText('Slack: on, nothing sent yet.')).toBeInTheDocument();
    expect(
      stand.getByText(
        `The last notice could not be sent ${formatAgo('2026-10-05T09:50:00.000Z')}: Slack answered 404: no_service. 2 notices wait for it.`,
      ),
    ).toBeInTheDocument();
    expect(stand.getByText('Telegram: off, nothing sent yet.')).toBeInTheDocument();
    expect(stand.queryByText(/show on this page alone/)).not.toBeInTheDocument();
    expect(stand.getByRole('link', { name: 'Set the channels up on the Notifications page' })).toHaveAttribute(
      'href',
      '/notifications',
    );

    auto = makeAutoTopUpView({
      notifications: [
        makeChannelStatus({ kind: 'email' }),
        makeChannelStatus({ kind: 'slack' }),
        makeChannelStatus({ kind: 'telegram', saved: true, enabled: false }),
      ],
    });
    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Auto top-up' }));
    expect(
      await screen.findByText('No channel is on, so the alerts and warnings show on this page alone.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Email: not set up.')).toBeInTheDocument();
    expect(screen.getByText('Slack: not set up.')).toBeInTheDocument();
  });

  it('shows each job with its pause switch, its last run and its outcome, and pauses one', async () => {
    let auto = makeAutoTopUpView({
      jobs: makeAutoTopUpView().jobs.map((job) =>
        job.job === 'stamp' ? { ...job, lastOk: false, lastOutcome: 'The manager did not answer.' } : job,
      ),
    });
    const fetchMock = serve(
      () => auto,
      [
        {
          path: JOB_WALLET,
          method: 'PUT',
          respond: () => {
            auto = {
              ...auto,
              jobs: auto.jobs.map((job) =>
                job.job === 'wallet'
                  ? { ...job, paused: true, pausedBy: 'operator', pausedAt: new Date().toISOString() }
                  : job,
              ),
            };
            return jsonOk(auto);
          },
        },
      ],
    );
    await openTab();

    const jobs = section('Jobs');
    expect(await jobs.findByRole('switch', { name: 'Alert job' })).toBeChecked();
    expect(jobs.getByRole('switch', { name: 'Stamp job' })).toBeChecked();
    const ran = formatAgo('2026-10-05T09:55:00.000Z');
    expect(jobs.getByText(`Last run ${ran}: The alert job found nothing to do.`)).toBeInTheDocument();
    expect(jobs.getByText(`Last run ${ran}: The manager did not answer.`)).toBeInTheDocument();

    fireEvent.click(jobs.getByRole('switch', { name: 'Wallet job' }));
    await waitFor(() => expect(jobs.getByRole('switch', { name: 'Wallet job' })).not.toBeChecked());
    expect(jobs.getByText('Paused by operator, less than a minute ago.')).toBeInTheDocument();
    expect(bodiesOf(fetchMock, JOB_WALLET)).toEqual([{ paused: true }]);
  });

  it('runs the jobs at once with Run jobs now, under the jobs as Save numbers is under the numbers', async () => {
    let auto = makeAutoTopUpView();
    const fetchMock = serve(
      () => auto,
      [
        {
          path: RUN,
          method: 'POST',
          respond: () => {
            const at = new Date().toISOString();
            auto = {
              ...auto,
              jobs: auto.jobs.map((job) => ({ ...job, lastRunAt: at, lastOutcome: `The ${job.job} job ran now.` })),
            };
            return jsonOk(auto);
          },
        },
      ],
    );
    await openTab();

    const jobs = section('Jobs');
    const run = await jobs.findByRole('button', { name: 'Run jobs now' });
    expect(run).toHaveClass('MuiButton-contained');
    const lastJob = jobs.getByRole('switch', { name: 'Stamp job' });
    expect(lastJob.compareDocumentPosition(run) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(run);
    expect(await jobs.findByText('Last run less than a minute ago: The stamp job ran now.')).toBeInTheDocument();
    expect(jobs.getByText('Last run less than a minute ago: The alert job ran now.')).toBeInTheDocument();
    const posts = fetchMock.mock.calls.filter(([url, init]) => String(url) === RUN && init?.method === 'POST');
    expect(posts).toHaveLength(1);
  });

  it('says why the jobs could not be run, and keeps their last runs', async () => {
    serve(
      () => makeAutoTopUpView(),
      [
        {
          path: RUN,
          method: 'POST',
          respond: () =>
            jsonError(409, {
              error: 'jobs_running',
              message: 'Another backend of the admin is running the jobs right now. Their runs show here once it ends.',
            }),
        },
      ],
    );
    await openTab();

    const jobs = section('Jobs');
    fireEvent.click(await jobs.findByRole('button', { name: 'Run jobs now' }));
    expect(
      await jobs.findByText(
        'Another backend of the admin is running the jobs right now. Their runs show here once it ends.',
      ),
    ).toBeInTheDocument();
    const ran = formatAgo('2026-10-05T09:55:00.000Z');
    expect(jobs.getByText(`Last run ${ran}: The alert job found nothing to do.`)).toBeInTheDocument();
    expect(jobs.getByRole('button', { name: 'Run jobs now' })).toBeEnabled();
  });

  it('offers no run while every job is paused', async () => {
    const paused = makeAutoTopUpView();
    serve(() => ({ ...paused, jobs: paused.jobs.map((job) => ({ ...job, paused: true, pausedBy: 'operator' })) }));
    await openTab();

    expect(await section('Jobs').findByRole('button', { name: 'Run jobs now' })).toBeDisabled();
  });

  it('says why the view could not be read, with Retry', async () => {
    let fail = true;
    mockFetch([
      { path: '/api/funding', respond: () => jsonOk(makeView()) },
      {
        path: AUTO,
        respond: () =>
          fail
            ? jsonError(500, { error: 'internal', message: 'The database did not answer.' })
            : jsonOk(makeAutoTopUpView()),
      },
    ]);
    renderWithProviders(<FundingPage />);
    fireEvent.click(screen.getByRole('tab', { name: 'Auto top-up' }));

    expect(await screen.findByText('Auto top-up could not be read: The database did not answer.')).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Where things stand' })).toBeInTheDocument();
  });
});

describe('the numbers', () => {
  it('shows the saved numbers, with the daily ceiling empty while it follows the estimate', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();

    expect(await screen.findByRole('textbox', { name: 'Top up when under (days)' })).toHaveValue('7');
    expect(field('Top up to (days)')).toHaveValue('14');
    expect(field('Look ahead (days)')).toHaveValue('1');
    expect(field('Margin (%)')).toHaveValue('10');
    expect(field('xDAI warning (xDAI)')).toHaveValue('0.1');
    expect(field('Chequebook warning (xBZZ)')).toHaveValue('1');
    expect(screen.getByText("A node's chequebook holding less is warned about.")).toBeInTheDocument();
    expect(field('Daily ceiling (xBZZ)')).toHaveValue('');
    expect(screen.getByText('Empty, it follows half the monthly estimate.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeDisabled();
  });

  it('puts the chequebook warning beside the xDAI warning, and the daily ceiling on the next row', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();
    await screen.findByRole('textbox', { name: 'Chequebook warning (xBZZ)' });

    const numbers = section('Numbers');
    expect(numbers.getAllByRole('textbox').map((box) => box.id)).toEqual([
      'auto-top-up-topUpUnderDays',
      'auto-top-up-topUpToDays',
      'auto-top-up-lookAheadDays',
      'auto-top-up-marginPercent',
      'auto-top-up-xdaiWarning',
      'auto-top-up-chequebookWarning',
      'auto-top-up-dailyCeiling',
    ]);
  });

  it('refuses a chequebook warning left empty or that is no amount, and counts a change of it', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();
    await screen.findByRole('textbox', { name: 'Chequebook warning (xBZZ)' });

    type('Chequebook warning (xBZZ)', '');
    expect(screen.getByText(CHEQUEBOOK_WARNING_EMPTY)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeDisabled();
    type('Chequebook warning (xBZZ)', 'one');
    expect(screen.getByText(/^The chequebook warning: /)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeDisabled();
    type('Chequebook warning (xBZZ)', '1.0');
    expect(screen.getByRole('button', { name: 'Save numbers' }), 'the same amount is no change').toBeDisabled();
    type('Chequebook warning (xBZZ)', '0.5');
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeEnabled();
  });

  it('shows why the numbers cannot be saved before a save', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();
    await screen.findByRole('textbox', { name: 'Top up to (days)' });

    type('Top up to (days)', '6');
    expect(screen.getByText('Top up to is more days than Top up when under.')).toBeInTheDocument();
    type('Top up to (days)', '14');
    type('Look ahead (days)', '4');
    expect(screen.getByText('Look ahead is at most half of Top up when under.')).toBeInTheDocument();
    type('xDAI warning (xDAI)', '');
    expect(screen.getByText(XDAI_WARNING_EMPTY)).toBeInTheDocument();
    type('Margin (%)', '101');
    expect(screen.getByText('Margin is a whole number from 0 to 100.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeDisabled();
  });

  it('saves the numbers behind the password, and answers a wrong password', async () => {
    let auto = makeAutoTopUpView();
    let refuse = true;
    const fetchMock = serve(
      () => auto,
      [
        {
          path: SETTINGS,
          method: 'PUT',
          respond: (init) => {
            if (refuse) {
              refuse = false;
              return jsonError(401, { error: 'invalid_credentials', message: 'Wrong password.' });
            }
            const { settings } = JSON.parse(String(init?.body)) as { settings: AutoTopUpView['settings'] };
            auto = makeAutoTopUpView({
              settings,
              settingsSavedBy: 'operator',
              settingsSavedAt: new Date().toISOString(),
            });
            return jsonOk(auto);
          },
        },
      ],
    );
    await openTab();
    await screen.findByRole('textbox', { name: 'Top up to (days)' });

    type('Top up when under (days)', '10');
    type('Top up to (days)', '21');
    type('Chequebook warning (xBZZ)', '0.5');
    type('Daily ceiling (xBZZ)', '2.5');
    fireEvent.click(screen.getByRole('button', { name: 'Save numbers' }));

    const dialog = within(await screen.findByRole('dialog', { name: 'Save the auto top-up numbers' }));
    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'wrong' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await dialog.findByText('That is not your password.')).toBeInTheDocument();

    fireEvent.change(dialog.getByLabelText('Your password'), { target: { value: 'right' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const sent = {
      topUpUnderDays: 10,
      topUpToDays: 21,
      lookAheadDays: 1,
      marginPercent: 10,
      xdaiWarningWei: '100000000000000000',
      chequebookWarningPlur: xbzz('0.5'),
      dailyCeilingPlur: xbzz('2.5'),
    };
    expect(bodiesOf(fetchMock, SETTINGS)).toEqual([
      { password: 'wrong', settings: sent },
      { password: 'right', settings: sent },
    ]);
    // The dialog leaves the DOM before its modal hands the page back: MUI lifts aria-hidden from the page in an effect
    // that runs after the unmount, so the form is found once it is accessible again.
    expect(await screen.findByRole('textbox', { name: 'Top up to (days)' })).toHaveValue('21');
    expect(field('Daily ceiling (xBZZ)')).toHaveValue('2.5');
    expect(field('Chequebook warning (xBZZ)')).toHaveValue('0.5');
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeDisabled();
    expect(screen.getByText('Saved by operator, less than a minute ago.')).toBeInTheDocument();
  });

  it('keeps what was typed while another tab is shown', async () => {
    serve(() => makeAutoTopUpView());
    await openTab();
    await screen.findByRole('textbox', { name: 'Margin (%)' });

    type('Margin (%)', '15');
    fireEvent.click(screen.getByRole('tab', { name: 'Balance' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Auto top-up' }));

    expect(await screen.findByRole('textbox', { name: 'Margin (%)' })).toHaveValue('15');
    expect(screen.getByRole('button', { name: 'Save numbers' })).toBeEnabled();
  });
});

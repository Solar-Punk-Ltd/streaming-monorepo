import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_THUMBNAIL_TEXT,
  BACKGROUND_READ_HEADER,
  BACKGROUND_READ_VALUE,
  type ArchiveBuyTerms,
  type ArchiveCopy,
  type ArchiveJobItem,
  type ArchiveJobSummary,
  type ArchiveOptionsResponse,
  type ArchiveQuality,
  type ArchiveStamp,
  type ExportSummary,
  type Stream,
} from '@streaming-monorepo/web2-admin-common';

import { AppShell } from '../components/AppShell';
import type { BuyStampDialogProps } from '../components/archive/archiveSeams';
import { ArchivePanel, CANCEL_ARCHIVE_PROMPT } from '../components/archive/ArchivePanel';
import {
  ARCHIVE_POLL_ACTIVE_MS,
  ARCHIVE_POLL_IDLE_MS,
  decisionKey,
  useArchive,
} from '../components/archive/ArchiveProvider';
import { archiveActionLabel, estimateLine, estimateOf, formatXbzzRange } from '../components/archive/archiveJobText';
import { ExportPanel } from '../components/export/ExportPanel';
import { STREAM_PAGE_LINK_LABEL } from '../components/export/exportText';
import { JobIndicators, JobProviders } from '../components/Jobs';
import { StreamDetailsPage } from '../pages/StreamDetailsPage';
import {
  jsonError,
  jsonOk,
  makeIngest,
  makeStream,
  makeUser,
  mockFetch,
  renderWithProviders,
  type Route as MockRoute,
  waitForPageHandedBack,
} from './helpers';
import { makeView } from './fundingFixtures';
import { fakeFundingRuns, makeRun, OPEN_RUN_ID, startedWith, WithRuns, type FakeFundingRuns } from './fundingRunsFake';

const { PICK } = vi.hoisted(() => ({ PICK: { depth: 22, days: 30, label: 'Keynotes' } }));

// The buy dialog is a part of its own, with its own tests. Here it stands as a dialog that starts the funding run of one
// choice, with nothing to fund, for the archive it was opened for, as the dialog does, and says which node it would
// fund. Its confirm step's parts stay as they are.
vi.mock('../components/archive/BuyStampDialog', async (importOriginal) => {
  const { Dialog } = await import('@mui/material');
  const { archiveStampRunStart, useFundingRunStart } = await import('../components/funding/fundingRunStart');
  function BuyDouble({ open, chunkCount, payerNodeId, jobId, onClose }: BuyStampDialogProps) {
    const { start } = useFundingRunStart();
    return (
      <Dialog open={open} onClose={onClose} aria-labelledby="buy-double-title">
        <h2 id="buy-double-title">buy a new archive stamp</h2>
        <p>Sized for {chunkCount} chunks</p>
        <p>Paid by {payerNodeId ?? 'a node not read yet'}</p>
        <p>For archive {jobId ?? 'none'}</p>
        <button
          type="button"
          onClick={() =>
            void start(archiveStampRunStart('Buy an archive stamp', PICK, new Map(), jobId ?? null)).then((outcome) => {
              if (outcome !== 'refused') onClose();
            })
          }
        >
          Start the wizard
        </button>
      </Dialog>
    );
  }
  return {
    ...(await importOriginal<typeof import('../components/archive/BuyStampDialog')>()),
    BuyStampDialog: BuyDouble,
  };
});

// The shell shows its header, and the job indicators in it, to a signed-in user: here one the session check found.
vi.mock('../auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../auth')>()),
  useAuth: () => ({ user: makeUser({ username: 'ada' }), logOut: vi.fn() }),
}));

const ID = '7d3c0e5a-2a8b-4f61-9c1e-3b2a1f0e9d8c';
const JOB_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const EXPORT_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const TALKS = 'a1'.repeat(32);
const SPRING = 'b2'.repeat(32);
const AUTUMN = 'c3'.repeat(32);

const TERMS: ArchiveBuyTerms = {
  postage: { pricePerChunkPerBlockPlur: '24000', blockSeconds: 5, minimumValidityBlocks: 17280 },
  walletXbzzPlur: '500000000000000000',
  walletXdaiWei: '1000000000000000000',
  defaultDays: 30,
  minimumDays: 2,
};

function makeQuality(overrides: Partial<ArchiveQuality> = {}): ArchiveQuality {
  return {
    rendition: '1080p',
    label: '1080p',
    width: 1920,
    height: 1080,
    durationSeconds: 3600,
    state: 'none',
    batchId: null,
    batchLabel: null,
    chunks: null,
    bytes: null,
    parityMissing: 0,
    completedAt: null,
    completedBy: null,
    copies: [],
    estimatedChunks: 544_000,
    estimatedBytes: 2_200_000_000,
    estimatedBzzLowPlur: '4200000000000000',
    estimatedBzzHighPlur: '6300000000000000',
    estimatedSeconds: 3400,
    unavailable: null,
    ...overrides,
  };
}

function q720(overrides: Partial<ArchiveQuality> = {}): ArchiveQuality {
  return makeQuality({
    rendition: '720p',
    label: '720p',
    width: 1280,
    height: 720,
    estimatedChunks: 300_000,
    estimatedBytes: 1_200_000_000,
    estimatedBzzLowPlur: '2300000000000000',
    estimatedBzzHighPlur: '3500000000000000',
    estimatedSeconds: 1900,
    ...overrides,
  });
}

function makeStamp(overrides: Partial<ArchiveStamp> = {}): ArchiveStamp {
  return {
    batchId: TALKS,
    label: 'Talks',
    nodeId: 'catalogue',
    nodeLabel: 'Catalogue node',
    depth: 22,
    immutable: true,
    state: 'active',
    ttlSeconds: 200 * 86_400,
    fillRatio: 0.3,
    writable: true,
    designatedAt: '2026-11-01T10:00:00.000Z',
    effectiveChunks: 1_887_207,
    chunksStamped: 600_000,
    roomChunks: 1_287_207,
    qualitiesArchived: 2,
    expiresSoon: false,
    ...overrides,
  };
}

/** "Spring", nearly full: room for 10,000 chunks, which holds no quality of the recording. */
function springStamp(): ArchiveStamp {
  return makeStamp({ batchId: SPRING, label: 'Spring', depth: 20, roomChunks: 10_000, ttlSeconds: 20 * 86_400 });
}

function makeOptions(overrides: Partial<ArchiveOptionsResponse> = {}): ArchiveOptionsResponse {
  return {
    streamId: ID,
    title: 'Opening keynote',
    date: '2026-11-05',
    qualities: [makeQuality(), q720()],
    stamps: [makeStamp(), springStamp()],
    holdingStamps: [],
    buy: TERMS,
    chequebookAvailablePlur: null,
    summary: { state: 'none', archived: [], archivedOnly: false },
    thumbnail: { state: 'none', batchIds: [] },
    canListArchivedOnly: false,
    archivedOnlyHint: null,
    refusal: null,
    current: null,
    ...overrides,
  };
}

function makeItem(overrides: Partial<ArchiveJobItem> = {}): ArchiveJobItem {
  return {
    rendition: '1080p',
    label: '1080p',
    state: 'copying',
    result: null,
    segmentsTotal: 1800,
    segmentsDone: 450,
    chunksTotal: 544_000,
    chunksCopied: 136_000,
    chunksRebuilt: 0,
    parityMissing: 0,
    chunksSynced: 120_000,
    postsMade: 136_000,
    bytesCopied: 557_000_000,
    ...overrides,
  };
}

function makeJob(overrides: Partial<ArchiveJobSummary> = {}): ArchiveJobSummary {
  return {
    id: JOB_ID,
    streamId: ID,
    streamTitle: 'Opening keynote',
    state: 'copying',
    pauseReason: null,
    pauseMessage: null,
    pausedAt: null,
    holdsPlace: true,
    target: { kind: 'stamp', batchId: TALKS, label: 'Talks' },
    proposal: null,
    items: [makeItem()],
    chunksTotal: 544_000,
    chunksCopied: 136_000,
    bytesCopied: 557_000_000,
    chunksPerSecond: 160,
    secondsLeft: 2550,
    bzzEstimateLowPlur: '4200000000000000',
    bzzEstimateHighPlur: '6300000000000000',
    chequebookAvailablePlur: '20000000000000000',
    bzzSpentPlur: null,
    startedBy: 'other-operator',
    startedByYou: false,
    startedAt: '2026-11-10T10:00:00.000Z',
    finishedAt: null,
    dismissed: false,
    actions: ['pause', 'cancel'],
    ...overrides,
  };
}

/** Paused because "Talks" lacks room, started by the user who asks. */
function batchPause(overrides: Partial<ArchiveJobSummary> = {}): ArchiveJobSummary {
  return makeJob({
    state: 'paused',
    pauseReason: 'batch',
    pauseMessage: 'The archive stamp “Talks” lacks room for what is left.',
    pausedAt: '2026-11-10T10:30:00.000Z',
    startedByYou: true,
    startedBy: 'test-operator',
    actions: ['resume', 'use_stamp', 'buy_new', 'cancel'],
    ...overrides,
  });
}

function makeExport(overrides: Partial<ExportSummary> = {}): ExportSummary {
  return {
    id: EXPORT_ID,
    streamId: ID,
    streamTitle: 'Opening keynote',
    rendition: '720p',
    quality: '720p',
    state: 'reading',
    pauseReason: null,
    pauseMessage: null,
    pausedAt: null,
    segmentsTotal: 100,
    segmentsRead: 25,
    segmentsMissing: 0,
    bytesRead: 250_000_000,
    estimatedBytes: 1_000_000_000,
    durationSeconds: 200,
    fileName: null,
    sizeBytes: null,
    partial: false,
    startedBy: 'other-operator',
    startedByYou: false,
    startedAt: '2026-11-10T10:00:00.000Z',
    finishedAt: null,
    dismissed: false,
    actions: ['pause', 'cancel'],
    ...overrides,
  };
}

/** The archive's and the export's own routes: the archive on the server, the export, and the stream's options. */
function jobRoutes(
  archive: ArchiveJobSummary | null,
  options: ArchiveOptionsResponse = makeOptions(),
  exported: ExportSummary | null = null,
): MockRoute[] {
  return [
    { path: '/api/archive', respond: () => jsonOk({ archive }) },
    { path: '/api/export', respond: () => jsonOk({ export: exported }) },
    { path: `/api/streams/${ID}/archive`, respond: () => jsonOk(options) },
  ];
}

/** Opens the archive panel as a page does: the stream's page, the Archive page or a finished export. */
function Opener({ streamId, preselect }: { streamId: string | null; preselect?: string[] }) {
  const { openPanel } = useArchive();
  return (
    <button type="button" onClick={() => openPanel(streamId, preselect)}>
      Open the archive panel
    </button>
  );
}

/**
 * The panels and the job indicators as the shell holds them, with a button that opens the archive panel, under the
 * funding runs `runs`.
 */
function renderPanels(
  opener: { streamId: string | null; preselect?: string[] } = { streamId: ID },
  runs: FakeFundingRuns = fakeFundingRuns(),
) {
  return renderWithProviders(
    <JobProviders>
      <WithRuns runs={runs}>
        <Opener {...opener} />
        <JobIndicators />
        <ExportPanel />
        <ArchivePanel />
      </WithRuns>
    </JobProviders>,
  );
}

function recorded(overrides: Partial<Stream> = {}): Stream {
  return makeStream({
    id: ID,
    title: 'Opening keynote',
    status: 'vod',
    manifestIndex: 12,
    durationSeconds: 3600,
    ...overrides,
  });
}

/** The stream's page as the shell shows it, with the job indicators and both panels. */
function renderPage(stream: Stream, extra: MockRoute[]) {
  const fetchMock = mockFetch([
    ...extra,
    { path: `/api/streams/${ID}`, respond: () => jsonOk(stream) },
    { path: `/api/streams/${ID}/ingest`, respond: () => jsonOk(makeIngest()) },
    {
      path: '/api/config',
      respond: () => jsonOk({ feed: { owner: 'abc', topic: 'swarm-stream', topicHex: 'ff' }, viewerBaseUrl: null }),
    },
  ]);
  renderWithProviders(
    <JobProviders>
      <Routes>
        <Route
          path="/streams/:id"
          element={
            <>
              <StreamDetailsPage />
              <JobIndicators />
              <ExportPanel />
              <ArchivePanel />
            </>
          }
        />
      </Routes>
    </JobProviders>,
    { route: `/streams/${ID}` },
  );
  return fetchMock;
}

function bodyOf(fetchMock: ReturnType<typeof mockFetch>, method: string, path: string): unknown {
  const call = fetchMock.mock.calls.find(([input, init]) => String(input) === path && init?.method === method);
  return call ? JSON.parse(String(call[1]?.body)) : undefined;
}

describe('the archive in words', () => {
  it('gives a cost range in xBZZ, one figure when both ends round alike, and an estimate in one line', () => {
    expect(formatXbzzRange('4200000000000000', '6300000000000000')).toBe('0.42 to 0.63 xBZZ');
    expect(formatXbzzRange('4200000000000000', '4210000000000000')).toBe('0.42 xBZZ');
    expect(formatXbzzRange(null, '6300000000000000')).toBeNull();
    expect(estimateLine(estimateOf([makeQuality()]))).toBe(
      "About 2.2 GB, 544,000 chunks, 0.42 to 0.63 xBZZ from the catalogue node's chequebook, about 56 min 40 s",
    );
    expect(estimateLine(estimateOf([makeQuality({ estimatedBytes: null, estimatedSeconds: null })]))).toBe(
      "544,000 chunks, 0.42 to 0.63 xBZZ from the catalogue node's chequebook",
    );
  });

  it('names Resume after the reason the archive paused for', () => {
    expect(archiveActionLabel('resume', batchPause())).toBe('Try again');
    expect(archiveActionLabel('resume', batchPause({ pauseReason: 'funds' }))).toBe('Try again after funding it');
    expect(archiveActionLabel('resume', batchPause({ pauseReason: 'unreadable' }))).toBe('Try again');
    expect(archiveActionLabel('resume', batchPause({ pauseReason: 'user' }))).toBe('Resume');
  });

  it('brings the panel to front for the user who started the archive, once a pause or a purchase asks them', () => {
    expect(decisionKey(batchPause())).toBe(`${JOB_ID}@paused@2026-11-10T10:30:00.000Z`);
    expect(decisionKey(batchPause({ startedByYou: false }))).toBeNull();
    expect(decisionKey(batchPause({ pauseReason: 'user' }))).toBeNull();
    expect(decisionKey(makeJob({ state: 'awaiting_purchase', startedByYou: true }))).toBe(
      `${JOB_ID}@awaiting_purchase`,
    );
    expect(decisionKey(makeJob({ startedByYou: true }))).toBeNull();
  });
});

/** A copy of 1080p, whole, on "Talks". */
function onTalks(overrides: Partial<ArchiveQuality> = {}): ArchiveQuality {
  return makeQuality({
    state: 'complete',
    batchId: TALKS,
    batchLabel: 'Talks',
    chunks: 540_000,
    bytes: 2_200_000_000,
    completedAt: '2026-11-12T09:51:10.000Z',
    completedBy: 'alice',
    ...overrides,
  });
}

describe("the stream page's archive card", () => {
  it('shows each quality with its state, the stamps that run out soon, and the switch where it is offered', async () => {
    const hint = 'The stage batch that holds 720p has expired, so 720p no longer plays.';
    const expiring = makeStamp({ expiresSoon: true, ttlSeconds: 20 * 86_400 });
    const archived = makeOptions({
      qualities: [
        makeQuality({
          state: 'complete',
          batchId: TALKS,
          batchLabel: 'Talks',
          chunks: 540_000,
          bytes: 2_200_000_000,
          completedAt: '2026-11-12T09:51:10.000Z',
          completedBy: 'alice',
        }),
        q720(),
      ],
      stamps: [expiring],
      holdingStamps: [expiring],
      summary: { state: 'complete', archived: ['1080p'], archivedOnly: false },
      canListArchivedOnly: true,
      archivedOnlyHint: hint,
    });
    const fetchMock = renderPage(recorded({ archive: archived.summary }), [
      ...jobRoutes(null, archived),
      {
        path: `/api/streams/${ID}/archive/listing`,
        method: 'PUT',
        respond: () => jsonOk({ ...archived, summary: { ...archived.summary, archivedOnly: true } }),
      },
    ]);

    const card = await screen.findByRole('region', { name: 'archive' });
    expect(await within(card).findByText('Archived')).toBeInTheDocument();
    expect(
      within(card).getByText('2.2 GB on “Talks”, completed 2026-11-12 09:51:10 UTC by alice.'),
    ).toBeInTheDocument();
    expect(within(card).getByText('Not archived')).toBeInTheDocument();
    expect(within(card).getByText(/“Talks” has 20 days left/)).toBeInTheDocument();
    expect(within(card).getByText(hint)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Archive more qualities' })).toBeInTheDocument();

    const toggle = within(card).getByRole('switch', { name: 'List only archived qualities' });
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    expect(bodyOf(fetchMock, 'PUT', `/api/streams/${ID}/archive/listing`)).toEqual({ archivedOnly: true });
    // Once it is on, the hint to turn it on is said no more.
    expect(within(card).queryByText(hint)).not.toBeInTheDocument();
  });

  it('lists each copy of a quality, the best first, with its stamp’s time left, and how the image stands', async () => {
    const copy = (batchId: string, batchLabel: string, state: ArchiveCopy['state'], days: number): ArchiveCopy => ({
      batchId,
      batchLabel,
      state,
      chunks: state === 'partial' ? 200_000 : 540_000,
      bytes: state === 'partial' ? 800_000_000 : 2_200_000_000,
      parityMissing: 0,
      completedAt: state === 'partial' ? null : '2026-11-12T09:51:10.000Z',
      completedBy: state === 'partial' ? null : 'operator-a',
      batchTtlSeconds: days * 86_400,
    });
    const options = makeOptions({
      qualities: [
        onTalks({
          completedBy: 'operator-a',
          copies: [
            copy(AUTUMN, 'Autumn', 'partial', 300),
            copy(SPRING, 'Spring', 'complete', 40),
            copy(TALKS, 'Talks', 'complete', 200),
          ],
        }),
        q720(),
      ],
      summary: { state: 'complete', archived: ['1080p'], archivedOnly: false },
      thumbnail: { state: 'changed', batchIds: [] },
    });
    renderPage(recorded({ archive: options.summary }), jobRoutes(null, options));

    const card = await screen.findByRole('region', { name: 'archive' });
    const lines = await within(card).findAllByText(/^Archive[^:]*: \d/);
    expect(lines.map((line) => line.textContent)).toEqual([
      'Archived: 2.2 GB on “Talks”, completed 2026-11-12 09:51:10 UTC by operator-a. 200 days left on the stamp.',
      'Archived: 2.2 GB on “Spring”, completed 2026-11-12 09:51:10 UTC by operator-a. 40 days left on the stamp.',
      'Archive incomplete: 800 MB copied onto “Autumn” before the copy stopped. 300 days left on the stamp.',
    ]);
    expect(within(card).getByText(ARCHIVE_THUMBNAIL_TEXT.changed as string)).toBeInTheDocument();
  });

  it('says nothing of the image for a stream that has none', async () => {
    const options = makeOptions({ qualities: [onTalks(), q720()] });
    renderPage(recorded(), jobRoutes(null, options));

    const card = await screen.findByRole('region', { name: 'archive' });
    await within(card).findByText('2.2 GB on “Talks”, completed 2026-11-12 09:51:10 UTC by alice.');
    expect(within(card).queryByText(/thumbnail/i)).not.toBeInTheDocument();
  });

  it('warns of a full stamp that holds a copy and runs out soon, though no new copy can go onto it', async () => {
    const full = makeStamp({
      state: 'full',
      fillRatio: 1,
      chunksStamped: 1_887_207,
      roomChunks: 0,
      expiresSoon: true,
      ttlSeconds: 20 * 86_400,
    });
    const options = makeOptions({
      qualities: [onTalks(), q720()],
      stamps: [springStamp()],
      holdingStamps: [full],
      summary: { state: 'complete', archived: ['1080p'], archivedOnly: false },
      canListArchivedOnly: true,
    });
    renderPage(recorded({ archive: options.summary }), jobRoutes(null, options));

    const card = await screen.findByRole('region', { name: 'archive' });
    expect(
      await within(card).findByText(
        "“Talks” has 20 days left. Top it up on the Funding page's Stamps tab, or what it holds goes when it expires.",
      ),
    ).toBeInTheDocument();
  });

  it('says a stamp left on a former catalogue node is topped up outside the admin, and warns of none that ran out', async () => {
    const options = makeOptions({
      qualities: [
        onTalks(),
        q720({ state: 'expired', batchId: SPRING, batchLabel: 'Spring', chunks: 300_000, bytes: 1_200_000_000 }),
      ],
      stamps: [],
      holdingStamps: [
        makeStamp({ writable: false, expiresSoon: true, ttlSeconds: 20 * 86_400 }),
        makeStamp({
          batchId: SPRING,
          label: 'Spring',
          state: 'expired',
          writable: false,
          expiresSoon: true,
          ttlSeconds: 0,
        }),
      ],
      summary: { state: 'complete', archived: ['1080p'], archivedOnly: false },
      canListArchivedOnly: true,
    });
    renderPage(recorded({ archive: options.summary }), jobRoutes(null, options));

    const card = await screen.findByRole('region', { name: 'archive' });
    expect(
      await within(card).findByText(
        '“Talks” has 20 days left. Its node is the catalogue node no longer, so the admin does not top it up, and what it holds goes when it expires unless it is topped up outside the admin.',
      ),
    ).toBeInTheDocument();
    expect(within(card).queryByText(/“Spring” has/)).not.toBeInTheDocument();
    expect(within(card).getByText(/The stamp has expired\./)).toBeInTheDocument();
  });

  it('says of a copy on a stamp the manager no longer lists that it cannot be topped up and stays until it expires', async () => {
    const unlisted = makeOptions({
      qualities: [
        makeQuality({
          state: 'unlisted',
          batchId: TALKS,
          batchLabel: 'Talks',
          chunks: 540_000,
          bytes: 2_200_000_000,
          completedAt: '2026-11-12T09:51:10.000Z',
          completedBy: 'alice',
        }),
        q720(),
      ],
      summary: { state: 'unlisted', archived: ['1080p'], archivedOnly: false },
    });
    renderPage(recorded({ archive: unlisted.summary }), jobRoutes(null, unlisted));

    const card = await screen.findByRole('region', { name: 'archive' });
    expect(await within(card).findAllByText('Archive stamp not listed')).not.toHaveLength(0);
    expect(
      within(card).getByText(
        "2.2 GB on “Talks”, completed 2026-11-12 09:51:10 UTC by alice. The manager no longer lists this archive stamp, so it can't be topped up here. Its recordings stay on Swarm until the stamp expires.",
      ),
    ).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Archive more qualities' })).toBeInTheDocument();
  });

  it('is not on the page of a stream that holds no recording and has no archive', async () => {
    renderPage(makeStream({ id: ID, status: 'live', manifestIndex: null }), jobRoutes(null));
    await screen.findByRole('link', { name: 'Edit' });
    expect(screen.queryByRole('region', { name: 'archive' })).not.toBeInTheDocument();
  });

  it('opens the archive panel on the stream with its start action', async () => {
    renderPage(recorded(), jobRoutes(null));
    const card = await screen.findByRole('region', { name: 'archive' });
    fireEvent.click(await within(card).findByRole('button', { name: 'Archive this recording' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });
    expect(await within(panel).findByRole('checkbox', { name: /1080p/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /720p/ })).not.toBeChecked();
  });
});

describe('the archive panel', () => {
  it('offers each quality with its estimate, keeps a stamp without room out, and starts onto the stamp chosen', async () => {
    const fetchMock = mockFetch([
      ...jobRoutes(null),
      {
        path: `/api/streams/${ID}/archive`,
        method: 'POST',
        respond: () => jsonOk({ archive: makeJob({ state: 'measuring', startedByYou: true }) }, 202),
      },
    ]);
    renderPanels();
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });

    expect(
      await within(panel).findByText(
        "About 2.2 GB, 544,000 chunks, 0.42 to 0.63 xBZZ from the catalogue node's chequebook, about 56 min 40 s",
      ),
    ).toBeInTheDocument();
    expect(within(panel).getByRole('radio', { name: /Talks/ })).toBeChecked();
    expect(within(panel).getByRole('radio', { name: /Spring/ })).toBeDisabled();
    expect(within(panel).getByText(/Not enough room for 544,000 chunks/)).toBeInTheDocument();

    // Both qualities together, still on "Talks".
    fireEvent.click(within(panel).getByRole('checkbox', { name: /720p/ }));
    expect(within(panel).getByText(/^In all: About 3\.4 GB, 844,000 chunks/)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Start archive' }));

    await waitFor(() =>
      expect(bodyOf(fetchMock, 'POST', `/api/streams/${ID}/archive`)).toEqual({
        renditions: ['1080p', '720p'],
        target: { batchId: TALKS },
      }),
    );
    expect(
      await within(panel).findByText("Measuring the recording: each segment's size is read from Swarm."),
    ).toBeInTheDocument();
  });

  it('ticks the qualities it was opened with, and starts onto a new stamp when that is the choice', async () => {
    const fetchMock = mockFetch([
      ...jobRoutes(null),
      {
        path: `/api/streams/${ID}/archive`,
        method: 'POST',
        respond: () => jsonOk({ archive: makeJob({ state: 'measuring', startedByYou: true }) }, 202),
      },
    ]);
    renderPanels({ streamId: ID, preselect: ['720p'] });
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });

    expect(await within(panel).findByRole('checkbox', { name: /720p/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /1080p/ })).not.toBeChecked();
    fireEvent.click(within(panel).getByRole('radio', { name: /Buy a new archive stamp/ }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Start archive' }));

    await waitFor(() =>
      expect(bodyOf(fetchMock, 'POST', `/api/streams/${ID}/archive`)).toEqual({
        renditions: ['720p'],
        target: { buyNew: true },
      }),
    );
  });

  it('warns before a start when the chequebook can pay less than the picked qualities may cost, and still starts', async () => {
    mockFetch([
      ...jobRoutes(null, makeOptions({ chequebookAvailablePlur: '5000000000000000' })),
      {
        path: `/api/streams/${ID}/archive`,
        method: 'POST',
        respond: () => jsonOk({ archive: makeJob({ state: 'measuring', startedByYou: true }) }, 202),
      },
    ]);
    renderPanels();
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });

    expect(
      await within(panel).findByText(
        /The catalogue node's chequebook can pay 0\.50 xBZZ now, less than this archive may cost/,
      ),
    ).toBeInTheDocument();
    expect(within(panel).getByText(/the archive would then pause for funds/)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Start archive' })).toBeEnabled();
  });

  for (const [held, plur] of [
    ['holds enough', '10000000000000000'],
    ['was not read', null],
  ] as const) {
    it(`says nothing of the chequebook before a start when it ${held}`, async () => {
      mockFetch(jobRoutes(null, makeOptions({ chequebookAvailablePlur: plur })));
      renderPanels();
      fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
      const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });
      expect(await within(panel).findByText(/^About 2\.2 GB/)).toBeInTheDocument();
      expect(within(panel).queryByText(/less than this archive may cost/)).not.toBeInTheDocument();
    });
  }

  it('says why no archive can start now, and Start stays disabled', async () => {
    const refusal = 'The export of "Opening keynote" (720p) is under way. One job runs at a time.';
    mockFetch(jobRoutes(null, makeOptions({ refusal: { problem: 'busy', message: refusal } })));
    renderPanels();
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });

    expect(await within(panel).findByText(refusal)).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Start archive' })).toBeDisabled();
  });

  it('comes to front for the user who started an archive that paused on its stamp, with every choice', async () => {
    const options = makeOptions({
      stamps: [makeStamp(), makeStamp({ batchId: AUTUMN, label: 'Autumn', roomChunks: 1_000_000 })],
    });
    const fetchMock = mockFetch([
      ...jobRoutes(batchPause(), options),
      {
        path: `/api/archive/${JOB_ID}/actions`,
        method: 'POST',
        respond: () => jsonOk({ archive: makeJob({ target: { kind: 'stamp', batchId: AUTUMN, label: 'Autumn' } }) }),
      },
    ]);
    renderPanels({ streamId: null });

    const panel = await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' });
    expect(within(panel).getByText('The archive stamp “Talks” lacks room for what is left.')).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Buy a new archive stamp' })).toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Cancel archive' })).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Use another stamp' }));
    const picker = await screen.findByRole('dialog', { name: 'Use another archive stamp' });
    // The stamp in use is left out, and the first other one that holds what is left is chosen.
    expect(await within(picker).findByRole('radio', { name: /Autumn/ })).toBeChecked();
    expect(within(picker).queryByRole('radio', { name: /Talks/ })).not.toBeInTheDocument();
    fireEvent.click(within(picker).getByRole('button', { name: 'Use this stamp' }));

    await waitFor(() =>
      expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({
        action: 'use_stamp',
        batchId: AUTUMN,
      }),
    );
  });

  it('leaves the panel closed for everyone else, whose indicator says the archive needs a decision', async () => {
    mockFetch(jobRoutes(batchPause({ startedByYou: false, startedBy: 'other-operator' })));
    renderPanels({ streamId: null });

    const widget = await screen.findByRole('status', { name: 'archive' });
    expect(within(widget).getByText('Paused: needs a decision')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(within(widget).getByRole('button', { name: 'open the archive' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' });
    expect(within(panel).getByText(/started by other-operator/)).toBeInTheDocument();
  });

  it("starts the archive's funding run from the buy dialog, for the stamp the archive proposes", async () => {
    const job: ArchiveJobSummary = makeJob({
      state: 'awaiting_purchase',
      holdsPlace: false,
      startedByYou: true,
      startedBy: 'test-operator',
      target: { kind: 'purchase', purchase: null },
      proposal: {
        chunkCount: 544_000,
        depth: 22,
        days: 30,
        costPlur: '100663296000000000',
        shortfallPlur: null,
        terms: TERMS,
      },
      items: [makeItem({ state: 'waiting', chunksCopied: 0 })],
      actions: ['use_stamp', 'cancel'],
    });
    const fetchMock = mockFetch([
      { path: '/api/archive', respond: () => jsonOk({ archive: job }) },
      { path: '/api/export', respond: () => jsonOk({ export: null }) },
      { path: '/api/funding', respond: () => jsonOk(makeView()) },
      { path: `/api/archive/${JOB_ID}/confirm-purchase`, method: 'POST', respond: () => jsonOk({ archive: job }) },
    ]);
    const runs = fakeFundingRuns();
    renderPanels({ streamId: null }, runs);

    // The dialog comes to front on the proposal, for that archive, and funds the catalogue node as the view names it.
    const buy = await screen.findByRole('dialog', { name: 'buy a new archive stamp' });
    expect(within(buy).getByText('Sized for 544000 chunks')).toBeInTheDocument();
    expect(await within(buy).findByText('Paid by catalogue:bee')).toBeInTheDocument();
    expect(within(buy).getByText(`For archive ${JOB_ID}`)).toBeInTheDocument();
    fireEvent.click(within(buy).getByRole('button', { name: 'Start the wizard' }));

    // The run names the archive, which it holds; its wizard, which the header draws, confirms the purchase.
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)).toEqual({
      choice: { kind: 'archive_job', jobId: JOB_ID, ...PICK },
      title: 'Buy an archive stamp',
      needs: [],
    });
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'buy a new archive stamp' })).not.toBeInTheDocument(),
    );
    // The panel draws no wizard of its own, and confirms nothing itself.
    expect(screen.queryByRole('dialog', { name: 'Buy an archive stamp' })).not.toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/confirm-purchase`)).toBeUndefined();
  });

  it('opens the open run that holds the archive in place of a new one', async () => {
    mockFetch([
      {
        path: '/api/archive',
        respond: () =>
          jsonOk({
            archive: makeJob({
              state: 'awaiting_purchase',
              holdsPlace: false,
              startedByYou: true,
              target: { kind: 'purchase', purchase: null },
              proposal: {
                chunkCount: 544_000,
                depth: 22,
                days: 30,
                costPlur: '100663296000000000',
                shortfallPlur: null,
                terms: TERMS,
              },
              actions: ['use_stamp', 'cancel'],
            }),
          }),
      },
      { path: '/api/export', respond: () => jsonOk({ export: null }) },
      { path: '/api/funding', respond: () => jsonOk(makeView()) },
    ]);
    const holder = makeRun({
      title: 'Buy an archive stamp',
      choice: { kind: 'archive_job', jobId: JOB_ID, depth: 22, days: 30, label: null },
    });
    const runs = fakeFundingRuns({ runs: [holder] });
    renderPanels({ streamId: null }, runs);

    const buy = await screen.findByRole('dialog', { name: 'buy a new archive stamp' });
    fireEvent.click(within(buy).getByRole('button', { name: 'Start the wizard' }));

    await waitFor(() => expect(runs.openRun).toHaveBeenCalledWith(OPEN_RUN_ID));
    expect(runs.start).not.toHaveBeenCalled();
  });

  it('starts the run for the archive the buy dialog was opened for, never for a new one read meanwhile', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const OTHER_JOB_ID = '9e8d7c6b-5a4f-4e3d-8c2b-1a0f9e8d7c6b';
    const awaitingPurchase = (overrides: Partial<ArchiveJobSummary>) =>
      makeJob({
        state: 'awaiting_purchase',
        holdsPlace: false,
        target: { kind: 'purchase', purchase: null },
        proposal: {
          chunkCount: 544_000,
          depth: 22,
          days: 30,
          costPlur: '100663296000000000',
          shortfallPlur: null,
          terms: TERMS,
        },
        items: [makeItem({ state: 'waiting', chunksCopied: 0 })],
        actions: ['use_stamp', 'cancel'],
        ...overrides,
      });
    let job = awaitingPurchase({ startedByYou: true, startedBy: 'test-operator' });
    mockFetch([
      { path: '/api/archive', respond: () => jsonOk({ archive: job }) },
      { path: '/api/export', respond: () => jsonOk({ export: null }) },
      { path: '/api/funding', respond: () => jsonOk(makeView()) },
    ]);
    const runs = fakeFundingRuns();
    renderPanels({ streamId: null }, runs);
    const buy = await screen.findByRole('dialog', { name: 'buy a new archive stamp' });

    // Meanwhile another user cancelled this archive and started one of another recording, waiting for a stamp.
    job = awaitingPurchase({ id: OTHER_JOB_ID, streamTitle: 'Closing talk', startedBy: 'other-operator' });
    await act(() => vi.advanceTimersByTimeAsync(ARCHIVE_POLL_ACTIVE_MS));
    await waitFor(() => expect(screen.getAllByText(/Closing talk/).length).toBeGreaterThan(0));

    expect(within(buy).getByText(`For archive ${JOB_ID}`)).toBeInTheDocument();
    fireEvent.click(within(buy).getByRole('button', { name: 'Start the wizard' }));
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)?.choice).toEqual({ kind: 'archive_job', jobId: JOB_ID, ...PICK });
    vi.useRealTimers();
  });

  it('asks before cancelling, and its X sends nothing', async () => {
    const fetchMock = mockFetch([
      ...jobRoutes(makeJob()),
      { path: `/api/archive/${JOB_ID}/actions`, method: 'POST', respond: () => jsonOk({ archive: null }) },
    ]);
    renderPanels({ streamId: null });
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' });
    expect(within(panel).getByText(/Copying to Swarm: 136,000 of 544,000 chunks/)).toBeInTheDocument();
    expect(within(panel).getByText('160 chunks a second, about 42 min 30 s left.')).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel archive' }));
    const ask = await screen.findByRole('dialog', { name: 'Cancel the archive?' });
    expect(within(ask).getByText(CANCEL_ARCHIVE_PROMPT)).toBeInTheDocument();
    // The question has no Cancel or Keep it: its X at the top right leaves the archive as it is.
    expect(within(ask).queryByRole('button', { name: 'Keep it' })).not.toBeInTheDocument();
    fireEvent.click(within(ask).getByRole('button', { name: 'close the dialog' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cancel the archive?' })).not.toBeInTheDocument());
    await waitForPageHandedBack();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);

    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel archive' }));
    const again = await screen.findByRole('dialog', { name: 'Cancel the archive?' });
    fireEvent.click(within(again).getByRole('button', { name: 'Cancel archive' }));
    await waitFor(() =>
      expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({ action: 'cancel' }),
    );
  });

  it('warns when the chequebook holds less than the copy may cost', async () => {
    mockFetch(jobRoutes(makeJob({ chequebookAvailablePlur: '5000000000000000' })));
    renderPanels({ streamId: null });
    fireEvent.click(screen.getByRole('button', { name: 'Open the archive panel' }));
    const panel = await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' });
    expect(
      within(panel).getByText(
        "Expected to cost the catalogue node's chequebook 0.42 to 0.63 xBZZ. It can pay 0.50 xBZZ now.",
      ),
    ).toBeInTheDocument();
    expect(within(panel).getByText(/The chequebook holds less than the copy may cost/)).toBeInTheDocument();
  });
});

/** The console as a signed-in user sees it: the shell, with its header, around a page. */
function renderShell() {
  return renderWithProviders(
    <AppShell>
      <p>The page under the header.</p>
    </AppShell>,
  );
}

/** A screen narrower than `sm`, a phone's, as MUI's media queries read it. */
function narrowScreen() {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query.includes('max-width'),
        media: query,
        onchange: null,
        addListener: () => undefined,
        removeListener: () => undefined,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  );
}

describe('the job indicators in the header', () => {
  it('sit in the header, which stays at the top, the running export before a paused archive', async () => {
    mockFetch(
      jobRoutes(
        makeJob({ state: 'paused', pauseReason: 'user', pauseMessage: 'Paused by alice.', holdsPlace: false }),
        makeOptions(),
        makeExport(),
      ),
    );
    renderShell();

    const header = screen.getByRole('banner');
    expect(getComputedStyle(header).position).toBe('sticky');
    const exported = await within(header).findByRole('status', { name: 'export' });
    const archive = await within(header).findByRole('status', { name: 'archive' });
    expect(exported.compareDocumentPosition(archive) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(exported).getByText('Opening keynote · 720p')).toBeInTheDocument();
    expect(within(exported).getByRole('progressbar', { hidden: true })).toHaveAttribute('aria-valuenow', '25');
    expect(within(archive).getByText('Opening keynote · 1080p')).toBeInTheDocument();
    expect(within(archive).getByText('Paused')).toBeInTheDocument();
    // A paused archive stands still, so it has no bar.
    expect(within(archive).queryByRole('progressbar', { hidden: true })).not.toBeInTheDocument();
    // Nothing floats over the page: no box around an indicator is fixed, as the cards' box was, over the user menu.
    for (const indicator of [exported, archive]) {
      for (let box: HTMLElement | null = indicator; box; box = box.parentElement) {
        expect(getComputedStyle(box).position).not.toBe('fixed');
      }
    }

    fireEvent.click(archive);
    expect(await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' })).toBeInTheDocument();
  });

  it('show a running archive before a kept export file, which offers Save file and close', async () => {
    mockFetch(
      jobRoutes(
        makeJob(),
        makeOptions(),
        makeExport({
          state: 'done',
          fileName: 'opening-keynote-720p.mp4',
          sizeBytes: 1_000_000_000,
          actions: ['dismiss', 'clear'],
        }),
      ),
    );
    renderPanels();

    const archive = await screen.findByRole('status', { name: 'archive' });
    const exported = await screen.findByRole('status', { name: 'export' });
    expect(archive.compareDocumentPosition(exported) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(archive).getByText('25% copied')).toBeInTheDocument();
    expect(within(archive).getByRole('progressbar', { hidden: true })).toHaveAttribute('aria-valuenow', '25');
    expect(within(archive).queryByRole('button', { name: 'close the archive' })).not.toBeInTheDocument();
    expect(within(exported).getByText('Ready to save, 1.0 GB')).toBeInTheDocument();
    expect(within(exported).queryByRole('progressbar', { hidden: true })).not.toBeInTheDocument();
    expect(within(exported).getByRole('link', { name: 'Save file' })).toHaveAttribute(
      'href',
      `/api/export/${EXPORT_ID}/file`,
    );
    expect(within(exported).getByRole('button', { name: 'close the export' })).toBeInTheDocument();
  });

  it('shrink to their icons on a narrow screen, with a dot when one needs a decision or is done', async () => {
    narrowScreen();
    mockFetch(
      jobRoutes(
        batchPause({ startedByYou: false, startedBy: 'other-operator' }),
        makeOptions(),
        makeExport({
          state: 'done',
          fileName: 'opening-keynote-720p.mp4',
          sizeBytes: 1_000_000_000,
          actions: ['dismiss', 'clear'],
        }),
      ),
    );
    renderShell();

    const header = screen.getByRole('banner');
    const archive = await within(header).findByRole('status', { name: 'archive' });
    const exported = await within(header).findByRole('status', { name: 'export' });
    // The icon, whose label gives the stream and where the job stands.
    const open = within(archive).getByRole('button', { name: 'Opening keynote · 1080p: Paused: needs a decision' });
    expect(
      within(exported).getByRole('button', { name: 'Opening keynote · 720p: Ready to save, 1.0 GB' }),
    ).toBeInTheDocument();
    expect(within(archive).queryByText('Paused: needs a decision')).not.toBeInTheDocument();
    expect(within(exported).queryByRole('link', { name: 'Save file' })).not.toBeInTheDocument();
    // An orange dot for the decision, a green one for the file ready to save.
    expect(archive.querySelector('.MuiBadge-dot.MuiBadge-colorWarning:not(.MuiBadge-invisible)')).not.toBeNull();
    expect(exported.querySelector('.MuiBadge-dot.MuiBadge-colorSuccess:not(.MuiBadge-invisible)')).not.toBeNull();

    fireEvent.click(open);
    expect(await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' })).toBeInTheDocument();
  });

  it('keep the close button of a finished job on a narrow screen, without Save file, and close it there', async () => {
    narrowScreen();
    const done = makeJob({
      state: 'done',
      holdsPlace: false,
      items: [makeItem({ state: 'done', result: 'complete', chunksCopied: 544_000 })],
      finishedAt: '2026-11-10T11:04:14.000Z',
      actions: ['dismiss'],
    });
    const fetchMock = mockFetch([
      ...jobRoutes(
        done,
        makeOptions(),
        makeExport({
          state: 'done',
          fileName: 'opening-keynote-720p.mp4',
          sizeBytes: 1_000_000_000,
          actions: ['dismiss', 'clear'],
        }),
      ),
      {
        path: `/api/archive/${JOB_ID}/actions`,
        method: 'POST',
        respond: () => jsonOk({ archive: { ...done, dismissed: true, actions: [] } }),
      },
    ]);
    renderShell();

    const header = screen.getByRole('banner');
    const archive = await within(header).findByRole('status', { name: 'archive' });
    const exported = await within(header).findByRole('status', { name: 'export' });
    expect(within(archive).getByRole('button', { name: 'Opening keynote · 1080p: Archived' })).toBeInTheDocument();
    expect(within(exported).getByRole('button', { name: 'close the export' })).toBeInTheDocument();
    // Save file stays in the panel on a narrow screen.
    expect(within(exported).queryByRole('link', { name: 'Save file' })).not.toBeInTheDocument();

    fireEvent.click(within(archive).getByRole('button', { name: 'close the archive' }));
    await waitFor(() => expect(within(header).queryByRole('status', { name: 'archive' })).not.toBeInTheDocument());
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({ action: 'dismiss' });
    // The close is the button's own click: it opens no panel.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(within(header).getByRole('status', { name: 'export' })).toBeInTheDocument();
  });

  it('say to confirm the new archive stamp while the archive waits for it, with no bar', async () => {
    mockFetch(jobRoutes(makeJob({ state: 'awaiting_purchase', holdsPlace: false, actions: ['use_stamp', 'cancel'] })));
    renderPanels({ streamId: null });

    const archive = await screen.findByRole('status', { name: 'archive' });
    expect(within(archive).getByText('Confirm the new archive stamp')).toBeInTheDocument();
    // It waits for a person, not for the node, so nothing moves.
    expect(within(archive).queryByRole('progressbar', { hidden: true })).not.toBeInTheDocument();
    // Another user started it, so the panel stays closed for this one.
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('close a finished archive for the user who asks', async () => {
    const done = makeJob({
      state: 'done',
      holdsPlace: false,
      items: [makeItem({ state: 'done', result: 'reduced', parityMissing: 12, chunksCopied: 544_000 })],
      finishedAt: '2026-11-10T11:04:14.000Z',
      bzzSpentPlur: '5100000000000000',
      actions: ['dismiss'],
    });
    const fetchMock = mockFetch([
      ...jobRoutes(done),
      {
        path: `/api/archive/${JOB_ID}/actions`,
        method: 'POST',
        respond: () => jsonOk({ archive: { ...done, dismissed: true, actions: [] } }),
      },
    ]);
    renderPanels();

    const widget = await screen.findByRole('status', { name: 'archive' });
    expect(within(widget).getByText('Archived, reduced protection')).toBeInTheDocument();
    fireEvent.click(within(widget).getByRole('button', { name: 'close the archive' }));
    await waitFor(() => expect(screen.queryByRole('status', { name: 'archive' })).not.toBeInTheDocument());
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({ action: 'dismiss' });
  });
});

describe('archiving a quality from a finished export', () => {
  it('opens the archive panel on that stream with the exported quality ticked', async () => {
    const kept = makeExport({
      state: 'done',
      fileName: 'opening-keynote-2026-11-05-720p.mp4',
      sizeBytes: 1_000_000_000,
      finishedAt: '2026-11-10T10:20:00.000Z',
      actions: ['dismiss', 'clear'],
    });
    mockFetch(jobRoutes(null, makeOptions(), kept));
    renderPanels();

    fireEvent.click(await screen.findByRole('button', { name: 'open the export' }));
    const download = await screen.findByRole('dialog', { name: '“Opening keynote”' });
    fireEvent.click(within(download).getByRole('button', { name: 'Archive this quality' }));

    const panel = await screen.findByRole('dialog', { name: 'Archive “Opening keynote”' });
    expect(await within(panel).findByRole('checkbox', { name: /720p/ })).toBeChecked();
    expect(within(panel).getByRole('checkbox', { name: /1080p/ })).not.toBeChecked();
  });
});

describe("the job dialog's title", () => {
  it('links to the stream’s page, which a plain click opens and closes the dialog, and a modifier click leaves open', async () => {
    mockFetch(jobRoutes(batchPause(), makeOptions()));
    renderWithProviders(
      <JobProviders>
        <Routes>
          <Route path="/" element={<p>The stream list</p>} />
          <Route path="/streams/:id" element={<p>The stream page</p>} />
        </Routes>
        <ArchivePanel />
      </JobProviders>,
    );

    // The dialog is named by its title alone, without the link beside it.
    const panel = await screen.findByRole('dialog', { name: 'Archive of “Opening keynote”' });
    const link = within(panel).getByRole('link', { name: STREAM_PAGE_LINK_LABEL });
    expect(link).toHaveAttribute('href', `/streams/${ID}`);

    fireEvent.click(link, { ctrlKey: true });
    expect(screen.getByRole('dialog', { name: 'Archive of “Opening keynote”' })).toBeInTheDocument();

    fireEvent.click(link);
    expect(await screen.findByText('The stream page')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('the timer that looks at the archive', () => {
  it('reads in the background, so an open console does not keep its session awake', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchMock = mockFetch(jobRoutes(null));
      renderPanels();
      const archiveReads = () =>
        fetchMock.mock.calls
          .filter(([input, init]) => String(input) === '/api/archive' && (init?.method ?? 'GET') === 'GET')
          .map(([, init]) => (init?.headers ?? {}) as Record<string, string>);
      await waitFor(() => expect(archiveReads().length).toBeGreaterThan(0));

      // The first look comes with the operator opening the console, so it is theirs.
      expect(archiveReads()[0]?.[BACKGROUND_READ_HEADER]).toBeUndefined();
      const before = archiveReads().length;
      await vi.advanceTimersByTimeAsync(ARCHIVE_POLL_IDLE_MS + 100);
      const timed = archiveReads().slice(before);
      expect(timed.length).toBeGreaterThan(0);
      for (const headers of timed) expect(headers[BACKGROUND_READ_HEADER]).toBe(BACKGROUND_READ_VALUE);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Dismiss all in a finished export's panel", () => {
  const doneExport = () =>
    makeExport({
      state: 'done',
      fileName: 'opening-keynote-720p.mp4',
      sizeBytes: 1_000_000_000,
      finishedAt: '2026-11-10T10:20:00.000Z',
      actions: ['dismiss', 'clear'],
    });
  const doneArchive = () =>
    makeJob({
      state: 'done',
      holdsPlace: false,
      items: [makeItem({ state: 'done', result: 'complete', chunksCopied: 544_000 })],
      finishedAt: '2026-11-10T11:04:14.000Z',
      actions: ['dismiss'],
    });

  /** The panels with `archive` and a finished export on the server, whose dismiss answers as `exportAnswer` says. */
  function renderWith(
    archive: ArchiveJobSummary | null,
    exportAnswer: () => Response = () => jsonOk({ export: null }),
  ) {
    const exported = doneExport();
    const fetchMock = mockFetch([
      ...jobRoutes(archive, makeOptions(), exported),
      { path: `/api/export/${EXPORT_ID}/actions`, method: 'POST', respond: exportAnswer },
      {
        path: `/api/archive/${JOB_ID}/actions`,
        method: 'POST',
        respond: () => jsonOk({ archive: archive && { ...archive, dismissed: true, actions: [] } }),
      },
    ]);
    renderPanels({ streamId: null });
    return fetchMock;
  }

  async function openExportPanel() {
    const exported = await screen.findByRole('status', { name: 'export' });
    fireEvent.click(within(exported).getByRole('button', { name: 'open the export' }));
    return screen.findByRole('dialog', { name: '“Opening keynote”' });
  }

  it('sits after Clear, and closes the finished export and the finished archive for this user, then the panel', async () => {
    const fetchMock = renderWith(doneArchive(), () =>
      jsonOk({ export: { ...doneExport(), dismissed: true, actions: ['clear'] } }),
    );
    await screen.findByRole('status', { name: 'archive' });

    const panel = await openExportPanel();
    const clear = within(panel).getByRole('button', { name: 'Clear' });
    expect(clear.nextElementSibling).toHaveTextContent('Dismiss all');

    fireEvent.click(within(panel).getByRole('button', { name: 'Dismiss all' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bodyOf(fetchMock, 'POST', `/api/export/${EXPORT_ID}/actions`)).toEqual({ action: 'dismiss' });
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({ action: 'dismiss' });
    await waitFor(() => expect(screen.queryByRole('status', { name: 'export' })).not.toBeInTheDocument());
    expect(screen.queryByRole('status', { name: 'archive' })).not.toBeInTheDocument();
  });

  it('leaves an archive that is still running alone', async () => {
    const fetchMock = renderWith(makeJob({ holdsPlace: false }), () =>
      jsonOk({ export: { ...doneExport(), dismissed: true, actions: ['clear'] } }),
    );

    const panel = await openExportPanel();
    fireEvent.click(within(panel).getByRole('button', { name: 'Dismiss all' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(bodyOf(fetchMock, 'POST', `/api/export/${EXPORT_ID}/actions`)).toEqual({ action: 'dismiss' });
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toBeUndefined();
    expect(screen.getByRole('status', { name: 'archive' })).toBeInTheDocument();
  });

  it('keeps the panel open and says so when a dismiss fails, while the other one still goes', async () => {
    const fetchMock = renderWith(doneArchive(), () => jsonError(500, { error: 'internal' }));
    await screen.findByRole('status', { name: 'archive' });

    const panel = await openExportPanel();
    fireEvent.click(within(panel).getByRole('button', { name: 'Dismiss all' }));
    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent('internal');
    expect(screen.getByRole('dialog', { name: '“Opening keynote”' })).toBeInTheDocument();
    expect(bodyOf(fetchMock, 'POST', `/api/archive/${JOB_ID}/actions`)).toEqual({ action: 'dismiss' });
  });
});

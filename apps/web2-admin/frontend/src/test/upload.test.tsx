import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  archiveBuyQuote,
  IMPORT_PART_MAX_BYTES,
  type ArchiveStampsResponse,
  type ExportSummary,
  type ImportActionRequest,
  type ImportOptionsResponse,
  type ImportQuality,
  type ImportStartRequest,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';

import { ImportOffsetError } from '../api';
import { ArchiveProvider } from '../components/archive/ArchiveProvider';
import { BUY_ARCHIVE_STAMP } from '../components/archive/BuyStampDialog';
import { ExportProvider } from '../components/export/ExportProvider';
import { START_WIZARD } from '../components/funding/StampBuyForm';
import { JobIndicators, JobProviders } from '../components/Jobs';
import { ImportProvider, useImport } from '../components/upload/ImportProvider';
import { PART_MIN_BYTES, RateMeter, sendFile } from '../components/upload/sender';
import { UploadPanel } from '../components/upload/UploadPanel';
import {
  chunksEstimate,
  fileMismatch,
  PART_LATE_MS,
  todayValue,
  videoDateToIso,
  waitingFor,
} from '../components/upload/uploadText';
import { ApiError } from '../http';
import { ARCHIVE, makeArchiveStamp, makeArchiveStamps, makeView, POSTAGE } from './fundingFixtures';
import { fakeFundingRuns, renderWithRuns, startedWith, type FakeFundingRuns } from './fundingRunsFake';
import { jsonError, jsonOk, makeStream, renderWithProviders, waitForPageHandedBack } from './helpers';

const STREAM_ID = '3c2b1a09-8f7e-4d6c-9b5a-0f1e2d3c4b5a';
const IMPORT_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const MIB = 1024 * 1024;
const LAST_MODIFIED = Date.parse('2026-11-20T09:00:00.000Z');
const STAMP = makeArchiveStamp();

function videoFile(name = 'talk.mp4', size = 9 * MIB, lastModified = LAST_MODIFIED): File {
  return new File([new Uint8Array(size)], name, { type: 'video/mp4', lastModified });
}

function makeImport(overrides: Partial<ImportSummary> = {}): ImportSummary {
  return {
    id: IMPORT_ID,
    streamId: STREAM_ID,
    streamTitle: 'Workshop recording',
    file: { fileName: 'talk.mp4', sizeBytes: 9 * MIB, lastModified: LAST_MODIFIED },
    batchId: STAMP.batchId,
    batchLabel: 'Talks',
    state: 'receiving',
    pauseReason: null,
    pauseMessage: null,
    pausedAt: null,
    pausedIn: null,
    bytesReceived: 0,
    lastPartAt: null,
    receivingBytesPerSecond: null,
    check: null,
    qualities: [],
    startedBy: 'admin',
    startedByYou: true,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    dismissed: false,
    actions: ['pause', 'replace_file', 'cancel'],
    publishWhenDone: false,
    streamStatus: 'draft',
    ...overrides,
  };
}

function quality(overrides: Partial<ImportQuality>): ImportQuality {
  return {
    name: 'source',
    label: null,
    by: null,
    width: 1920,
    height: 1080,
    state: 'waiting',
    preparedSeconds: 600,
    segmentsTotal: 300,
    segmentsWritten: 0,
    bytes: 375_000_000,
    chunksPosted: 0,
    chunksSynced: 0,
    ...overrides,
  };
}

function makeOptions(overrides: Partial<ImportOptionsResponse> = {}): ImportOptionsResponse {
  return {
    streamId: STREAM_ID,
    title: 'Workshop recording',
    refusal: null,
    current: null,
    maxBytes: 20_000_000_000,
    partMaxBytes: IMPORT_PART_MAX_BYTES,
    qualities: [
      { name: 'source', label: 'Source', required: true },
      { name: '720p', label: '720p', required: false },
      { name: '480p', label: '480p', required: false },
      { name: '360p', label: '360p', required: false },
    ],
    replacesExport: false,
    ...overrides,
  };
}

function makeExport(overrides: Partial<ExportSummary> = {}): ExportSummary {
  return {
    id: '0f1e2d3c-4b5a-4968-8776-655443322110',
    streamId: 'another-stream',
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

/**
 * The admin's API as the upload sees it, held in memory: the import, the export and no archive, the stamps, an
 * upload stream's options. Parts land at the offset the server holds and nowhere else. With `holdParts`, a part
 * waits until the console aborts it, as one on a slow line does.
 */
interface FakeApi {
  current: ImportSummary | null;
  exported: ExportSummary | null;
  options: ImportOptionsResponse;
  holdParts: boolean;
  created: unknown[];
  started: ImportStartRequest[];
  parts: { offset: number; size: number }[];
  /** Every offset a part was sent at, the refused ones too. */
  tried: number[];
  aborted: number;
  actions: ImportActionRequest[];
  /** An answer for the next part in place of the server's own, as the real routes give. */
  partAnswer: (() => Response) | null;
  /** The archive stamps as the admin answers them, and how many times they were read. */
  archiveStamps: ArchiveStampsResponse;
  stampReads: number;
}

function installApi(overrides: Partial<FakeApi> = {}): FakeApi {
  const api: FakeApi = {
    current: null,
    exported: null,
    options: makeOptions(),
    holdParts: false,
    created: [],
    started: [],
    parts: [],
    tried: [],
    aborted: 0,
    actions: [],
    partAnswer: null,
    archiveStamps: makeArchiveStamps({ stamps: [STAMP] }),
    stampReads: 0,
    ...overrides,
  };
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://admin.test');
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const body = () => JSON.parse(String(init?.body ?? '{}')) as unknown;

    if (path === '/api/import' && method === 'GET') return jsonOk({ import: api.current });
    if (path === '/api/export' && method === 'GET') return jsonOk({ export: api.exported });
    if (path === '/api/archive' && method === 'GET') return jsonOk({ archive: null });
    if (path === '/api/archive/stamps' && method === 'GET') {
      api.stampReads += 1;
      return jsonOk(api.archiveStamps);
    }
    if (path === '/api/funding' && method === 'GET') return jsonOk(makeView());
    if (path === '/api/streams/upload' && method === 'POST') {
      api.created.push(body());
      return jsonOk(makeStream({ id: STREAM_ID, title: 'Workshop recording' }), 201);
    }
    if (path === `/api/streams/${STREAM_ID}/import` && method === 'GET') return jsonOk(api.options);
    if (path === `/api/streams/${STREAM_ID}/import` && method === 'POST') {
      const start = body() as ImportStartRequest;
      api.started.push(start);
      api.current = makeImport({
        file: start.file,
        batchId: start.batchId,
        publishWhenDone: start.publishWhenDone ?? false,
      });
      return jsonOk(api.current, 201);
    }
    if (path === `/api/import/${IMPORT_ID}/file` && method === 'PUT') {
      const offset = Number(url.searchParams.get('offset'));
      const part = init?.body as Blob;
      api.tried.push(offset);
      if (api.partAnswer) return api.partAnswer();
      if (api.holdParts) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            api.aborted += 1;
            reject(new DOMException('The part was aborted.', 'AbortError'));
          });
        });
      }
      const current = api.current!;
      if (current.state !== 'receiving') {
        return jsonError(409, { error: 'import_refused', problem: 'not_now', message: 'Not taking its file now.' });
      }
      if (offset !== current.bytesReceived) {
        return jsonError(409, { error: 'import_offset', bytesReceived: current.bytesReceived });
      }
      api.parts.push({ offset, size: part.size });
      const bytesReceived = offset + part.size;
      const whole = bytesReceived >= current.file.sizeBytes;
      api.current = { ...current, bytesReceived, state: whole ? 'checking' : 'receiving' };
      return jsonOk({ bytesReceived });
    }
    if (path === `/api/import/${IMPORT_ID}/actions` && method === 'POST') {
      const request = body() as ImportActionRequest;
      api.actions.push(request);
      const current = api.current!;
      if (request.action === 'pause') {
        api.current = {
          ...current,
          state: 'paused',
          pauseReason: 'user',
          pausedIn: 'receiving',
          actions: ['resume', 'cancel'],
        };
      }
      if (request.action === 'replace_file') {
        api.current = { ...current, file: request.file, bytesReceived: 0, state: 'receiving', pauseReason: null };
      }
      if (request.action === 'cancel') api.current = null;
      return jsonOk({ import: api.current });
    }
    throw new Error(`unmocked request: ${method} ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return api;
}

/** Opens the panel as the Streams page and an upload stream's page do. */
function Openers() {
  const { openPanel } = useImport();
  return (
    <>
      <button type="button" onClick={() => openPanel(null)}>
        open a new upload
      </button>
      <button type="button" onClick={() => openPanel(STREAM_ID)}>
        open the stream upload
      </button>
    </>
  );
}

function renderConsole() {
  return renderWithProviders(
    <JobProviders>
      <Openers />
      <JobIndicators />
      <UploadPanel />
    </JobProviders>,
  );
}

/**
 * The console's jobs as `renderConsole` draws them, under the funding runs `runs` (`fakeFundingRuns`) in place of their
 * provider, with `moveOn` to tell the panel that a run moved on.
 */
function renderConsoleWithRuns(runs: FakeFundingRuns) {
  return renderWithRuns(
    <ExportProvider>
      <ArchiveProvider>
        <ImportProvider>
          <Openers />
          <UploadPanel />
        </ImportProvider>
      </ArchiveProvider>
    </ExportProvider>,
    runs,
  );
}

/** A video file of `size` bytes, without holding them: the start view reads only its name and size. */
function largeVideoFile(size: number): File {
  const file = videoFile();
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

/** Opens the panel for the upload stream, picks the file and waits until Start can be pressed. */
async function startIntoStream(file = videoFile()) {
  fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
  const start = await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' });
  fireEvent.change(within(start).getByLabelText('video file'), { target: { files: [file] } });
  await waitFor(() => expect(within(start).getByRole('button', { name: 'Start upload' })).toBeEnabled());
  return start;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sending the file in parts', () => {
  const quiet = () => undefined;

  it('sends each part at the offset the server holds, from where it holds the file', async () => {
    const offsets: number[] = [];
    const sendPart = vi.fn(async (_id: string, offset: number, part: Blob) => {
      offsets.push(offset);
      return offset + part.size;
    });
    const stop = await sendFile({
      importId: IMPORT_ID,
      file: new Blob([new Uint8Array(25)]),
      from: 5,
      partBytes: 10,
      signal: new AbortController().signal,
      onProgress: quiet,
      sendPart,
    });
    expect(stop).toBeNull();
    expect(offsets).toEqual([5, 15]);
  });

  it('goes on from the offset a refused part names, as the server holds the file', async () => {
    const offsets: number[] = [];
    const sendPart = vi.fn(async (_id: string, offset: number, part: Blob) => {
      offsets.push(offset);
      if (offsets.length === 1) throw new ImportOffsetError(12);
      return offset + part.size;
    });
    await sendFile({
      importId: IMPORT_ID,
      file: new Blob([new Uint8Array(30)]),
      from: 0,
      partBytes: 10,
      signal: new AbortController().signal,
      onProgress: quiet,
      sendPart,
    });
    expect(offsets).toEqual([0, 12, 22]);
  });

  it('tries a part the network lost again, and gives up after the waits', async () => {
    const sleep = vi.fn(async () => undefined);
    let fails = 1;
    const flaky = vi.fn(async (_id: string, offset: number, part: Blob) => {
      if (fails-- > 0) throw new TypeError('Failed to fetch');
      return offset + part.size;
    });
    const options = {
      importId: IMPORT_ID,
      file: new Blob([new Uint8Array(10)]),
      from: 0,
      partBytes: 10,
      signal: new AbortController().signal,
      onProgress: quiet,
      sleep,
      retryWaits: [1, 2, 3],
    };
    expect(await sendFile({ ...options, sendPart: flaky })).toBeNull();
    expect(flaky).toHaveBeenCalledTimes(2);

    const down = vi.fn(async (): Promise<number> => {
      throw new TypeError('Failed to fetch');
    });
    sleep.mockClear();
    expect(await sendFile({ ...options, sendPart: down })).toEqual({ kind: 'failed', message: 'Failed to fetch' });
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('stops at once on a part the server refuses, and quietly when aborted', async () => {
    const refused = vi.fn(async (): Promise<number> => {
      throw new ApiError("The part runs past the file's 20 bytes.", 'validation_error', 400);
    });
    const base = {
      importId: IMPORT_ID,
      file: new Blob([new Uint8Array(20)]),
      from: 0,
      partBytes: 10,
      onProgress: quiet,
    };
    expect(await sendFile({ ...base, signal: new AbortController().signal, sendPart: refused })).toEqual({
      kind: 'refused',
      message: "The part runs past the file's 20 bytes.",
    });
    expect(refused).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const sendPart = vi.fn(async (_id: string, offset: number, part: Blob) => offset + part.size);
    const stop = await sendFile({ ...base, signal: controller.signal, sendPart, onProgress: () => controller.abort() });
    expect(stop).toEqual({ kind: 'aborted' });
    expect(sendPart).toHaveBeenCalledTimes(1);
  });
});

describe('the part answers of the API', () => {
  const base = {
    importId: IMPORT_ID,
    file: new Blob([new Uint8Array(20)]),
    from: 0,
    partBytes: 10,
    onProgress: () => undefined,
  };

  it('stops without an error when the import takes no part now, or is gone', async () => {
    const notNow = vi.fn(async (): Promise<number> => {
      throw new ApiError('The upload is not receiving its file now, so it takes no part.', 'import_refused', 409);
    });
    expect(await sendFile({ ...base, signal: new AbortController().signal, sendPart: notNow })).toEqual({
      kind: 'stopped',
    });
    const gone = vi.fn(async (): Promise<number> => {
      throw new ApiError('Import not found', 'import_not_found', 404);
    });
    expect(await sendFile({ ...base, signal: new AbortController().signal, sendPart: gone })).toEqual({ kind: 'gone' });
    expect(notNow).toHaveBeenCalledTimes(1);
    expect(gone).toHaveBeenCalledTimes(1);
  });

  it('halves a part the server answers as too large, down to the least part, and then gives up', async () => {
    const sizes: number[] = [];
    // A server that takes parts of 5 bytes at most.
    const sendPart = vi.fn(async (_id: string, offset: number, part: Blob) => {
      sizes.push(part.size);
      if (part.size > 5) throw new ApiError('payload_too_large', 'payload_too_large', 413);
      return offset + part.size;
    });
    const file = new Blob([new Uint8Array(PART_MIN_BYTES * 4)]);
    const options = { ...base, file, partBytes: PART_MIN_BYTES * 4, signal: new AbortController().signal, sendPart };
    const stop = await sendFile(options);
    // 4 parts' worth, then 2, then the least part, which this server still refuses.
    expect(sizes).toEqual([PART_MIN_BYTES * 4, PART_MIN_BYTES * 2, PART_MIN_BYTES]);
    expect(stop).toEqual({ kind: 'refused', message: 'payload_too_large' });

    sizes.length = 0;
    const fits = vi.fn(async (_id: string, offset: number, part: Blob) => {
      sizes.push(part.size);
      if (part.size > PART_MIN_BYTES) throw new ApiError('payload_too_large', 'payload_too_large', 413);
      return offset + part.size;
    });
    expect(await sendFile({ ...options, sendPart: fits })).toBeNull();
    expect(sizes).toEqual([
      PART_MIN_BYTES * 4,
      PART_MIN_BYTES * 2,
      PART_MIN_BYTES,
      PART_MIN_BYTES,
      PART_MIN_BYTES,
      PART_MIN_BYTES,
    ]);
  });
});

describe('what the panel works out', () => {
  it('measures the rate over the last seconds', () => {
    const meter = new RateMeter();
    meter.add(0, 0);
    expect(meter.rate()).toBeNull();
    meter.add(2_000, 4_000_000);
    expect(meter.rate()).toBe(2_000_000);
  });

  it('tells a file picked again from another one by its name, size and last change', () => {
    const started = { fileName: 'talk.mp4', sizeBytes: 9 * MIB, lastModified: LAST_MODIFIED };
    expect(fileMismatch(videoFile(), started)).toBeNull();
    expect(fileMismatch(videoFile('other.mp4'), started)).toMatch(/not the file the upload started with/);
    expect(fileMismatch(videoFile('talk.mp4', 9 * MIB, LAST_MODIFIED + 1), started)).toMatch(/not the file/);
  });

  it('says how long a receiving upload has waited for a part, once it is late', () => {
    const now = Date.parse('2026-11-30T12:00:00.000Z');
    const recent = new Date(now - PART_LATE_MS + 1_000).toISOString();
    expect(waitingFor(makeImport({ lastPartAt: recent }), now)).toBeNull();
    expect(waitingFor(makeImport({ lastPartAt: new Date(now - 180_000).toISOString() }), now)).toBe('3 min');
    expect(waitingFor(makeImport({ state: 'checking', lastPartAt: recent }), now)).toBeNull();
  });

  it('keeps a video’s date as noon in UTC of that day, and refuses what is no date', () => {
    expect(videoDateToIso('2026-11-20')).toBe('2026-11-20T12:00:00.000Z');
    expect(videoDateToIso('2026-02-30')).toBeNull();
    expect(videoDateToIso('')).toBeNull();
  });

  it('estimates more room on the stamp for each quality added', () => {
    const alone = chunksEstimate(1_000_000_000, ['source']);
    expect(alone).toBeGreaterThan(1_000_000_000 / 4096);
    expect(chunksEstimate(1_000_000_000, ['source', '720p'])).toBeGreaterThan(alone);
  });
});

describe('the upload panel', () => {
  it('makes an upload stream, starts the import onto the stamp and sends the file in parts', async () => {
    const api = installApi();
    renderConsole();
    fireEvent.click(screen.getByRole('button', { name: 'open a new upload' }));
    const panel = await screen.findByRole('dialog', { name: 'Upload a video' });

    fireEvent.change(within(panel).getByRole('textbox', { name: /Title/ }), {
      target: { value: 'Workshop recording' },
    });
    fireEvent.change(within(panel).getByRole('textbox', { name: /Description/ }), {
      target: { value: 'The afternoon workshop.' },
    });
    fireEvent.change(within(panel).getByLabelText(/Video date/), { target: { value: '2026-11-20' } });
    fireEvent.change(within(panel).getByLabelText('video file'), { target: { files: [videoFile()] } });
    // The 480p is not wanted; the file's own quality cannot be unticked. No 1080p is offered: it is the tallest rung,
    // which only the file's own quality can be.
    expect(within(panel).queryByRole('checkbox', { name: '1080p' })).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('checkbox', { name: '480p' }));
    expect(within(panel).getByRole('checkbox', { name: 'Source' })).toBeDisabled();
    await waitFor(() =>
      expect(within(panel).getByRole('combobox', { name: 'Archive stamp' })).toHaveValue(STAMP.batchId),
    );
    // Publishing by hand is the default.
    expect(within(panel).getByRole('checkbox', { name: 'Publish when done' })).not.toBeChecked();
    fireEvent.click(within(panel).getByRole('button', { name: 'Start upload' }));

    await waitFor(() =>
      expect(api.parts).toEqual([
        { offset: 0, size: 4 * MIB },
        { offset: 4 * MIB, size: 4 * MIB },
        { offset: 8 * MIB, size: MIB },
      ]),
    );
    expect(api.created).toEqual([
      {
        title: 'Workshop recording',
        description: 'The afternoon workshop.',
        scheduledStartTime: '2026-11-20T12:00:00.000Z',
      },
    ]);
    expect(api.started).toEqual([
      {
        file: { fileName: 'talk.mp4', sizeBytes: 9 * MIB, lastModified: LAST_MODIFIED },
        batchId: STAMP.batchId,
        qualities: ['source', '720p', '360p'],
        publishWhenDone: false,
      },
    ]);
    // The panel follows the import now, and the header shows it to everyone.
    expect(await screen.findByRole('dialog', { name: '“Workshop recording”' })).toBeInTheDocument();
    const widget = screen.getByRole('status', { name: 'upload', hidden: true });
    expect(within(widget).getByText(/talk\.mp4/)).toBeInTheDocument();
  });

  it('asks a new upload stream for a description, and dates the video today unless another day is picked', async () => {
    const api = installApi();
    renderConsole();
    fireEvent.click(screen.getByRole('button', { name: 'open a new upload' }));
    const panel = await screen.findByRole('dialog', { name: 'Upload a video' });
    fireEvent.change(within(panel).getByRole('textbox', { name: /Title/ }), { target: { value: 'A talk' } });
    fireEvent.change(within(panel).getByLabelText('video file'), { target: { files: [videoFile()] } });
    await waitFor(() =>
      expect(within(panel).getByRole('combobox', { name: 'Archive stamp' })).toHaveValue(STAMP.batchId),
    );
    // Without a description the API refuses the stream, so the panel starts nothing.
    expect(within(panel).getByRole('button', { name: 'Start upload' })).toBeDisabled();
    expect(within(panel).getByLabelText(/Video date/)).toHaveValue(todayValue());

    fireEvent.change(within(panel).getByLabelText(/Video date/), { target: { value: '' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: /Description/ }), { target: { value: 'A talk.' } });
    expect(within(panel).getByRole('button', { name: 'Start upload' })).toBeDisabled();

    fireEvent.change(within(panel).getByLabelText(/Video date/), { target: { value: todayValue() } });
    fireEvent.click(within(panel).getByRole('button', { name: 'Start upload' }));
    await waitFor(() => expect(api.created).toHaveLength(1));
    expect(api.created[0]).toEqual({
      title: 'A talk',
      description: 'A talk.',
      scheduledStartTime: `${todayValue()}T12:00:00.000Z`,
    });
  });

  it('sends the file in the parts the server’s options say it takes', async () => {
    // Smaller than the contract's IMPORT_PART_MAX_BYTES, so a console that ignored the options would show it.
    const api = installApi({ options: makeOptions({ partMaxBytes: 2 * MIB }) });
    renderConsole();
    const start = await startIntoStream();
    fireEvent.click(within(start).getByRole('button', { name: 'Start upload' }));
    await waitFor(() =>
      expect(api.parts).toEqual([
        { offset: 0, size: 2 * MIB },
        { offset: 2 * MIB, size: 2 * MIB },
        { offset: 4 * MIB, size: 2 * MIB },
        { offset: 6 * MIB, size: 2 * MIB },
        { offset: 8 * MIB, size: MIB },
      ]),
    );
  });

  it('says why the options read at the start refuse it, and starts nothing', async () => {
    const busy = 'The upload of "Opening keynote" is cutting its video, started by other-operator.';
    const api = installApi();
    renderConsole();
    const start = await startIntoStream();
    api.options = makeOptions({ refusal: { problem: 'busy', message: busy } });
    fireEvent.click(within(start).getByRole('button', { name: 'Start upload' }));
    expect(await screen.findByText(busy)).toBeInTheDocument();
    expect(api.started).toEqual([]);
  });

  it('stops sending without an error when the upload is cancelled elsewhere', async () => {
    const api = installApi({ current: makeImport({ bytesReceived: 8 * MIB }) });
    renderConsole();
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    // Another user cancelled it while this part was on its way.
    api.partAnswer = () => {
      api.current = null;
      return jsonError(404, { error: 'import_not_found', id: IMPORT_ID });
    };
    fireEvent.change(within(panel).getByLabelText('the same video file'), { target: { files: [videoFile()] } });
    expect(await within(panel).findByText('No upload is on the server.')).toBeInTheDocument();
    expect(within(panel).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stops sending without an error when the upload is paused elsewhere, and shows the pause', async () => {
    const api = installApi({ current: makeImport({ bytesReceived: 8 * MIB }) });
    renderConsole();
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    api.partAnswer = () => {
      api.current = makeImport({
        bytesReceived: 8 * MIB,
        state: 'paused',
        pauseReason: 'user',
        pauseMessage: 'Paused by other-operator.',
        pausedIn: 'receiving',
        actions: ['resume', 'cancel'],
      });
      return jsonError(409, {
        error: 'import_refused',
        problem: 'not_now',
        message: 'The upload is not receiving its file now, so it takes no part.',
      });
    };
    fireEvent.change(within(panel).getByLabelText('the same video file'), { target: { files: [videoFile()] } });
    expect(await within(panel).findByText('Paused by other-operator.')).toBeInTheDocument();
    // The pause is the one alert: the part the server took no longer is no error of this tab's.
    expect(within(panel).getAllByRole('alert')).toHaveLength(1);
    expect(within(panel).queryByText(/takes no part/)).not.toBeInTheDocument();
    expect(within(panel).getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('says which job holds the place, and starts nothing while an export does', async () => {
    const api = installApi({ exported: makeExport() });
    renderConsole();
    await screen.findByRole('status', { name: 'export' });
    fireEvent.click(screen.getByRole('button', { name: 'open a new upload' }));
    const panel = await screen.findByRole('dialog', { name: 'Upload a video' });

    expect(
      within(panel).getByText(/The export of “Opening keynote” \(720p\), started by other-operator/),
    ).toBeVisible();
    fireEvent.change(within(panel).getByRole('textbox', { name: /Title/ }), { target: { value: 'A talk' } });
    fireEvent.change(within(panel).getByRole('textbox', { name: /Description/ }), { target: { value: 'A talk.' } });
    fireEvent.change(within(panel).getByLabelText('video file'), { target: { files: [videoFile()] } });
    await waitFor(() =>
      expect(within(panel).getByRole('combobox', { name: 'Archive stamp' })).toHaveValue(STAMP.batchId),
    );
    expect(within(panel).getByRole('button', { name: 'Start upload' })).toBeDisabled();
    expect(api.created).toEqual([]);
  });

  it('asks before a start deletes the kept export file', async () => {
    const api = installApi({ options: makeOptions({ replacesExport: true }) });
    renderConsole();
    const panel = await startIntoStream();
    expect(within(panel).getByText('Starting deletes the exported file kept on the server.')).toBeVisible();

    fireEvent.click(within(panel).getByRole('button', { name: 'Start upload' }));
    const confirm = await screen.findByRole('dialog', { name: 'Delete the exported file?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'close the dialog' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete the exported file?' })).toBeNull());
    await waitForPageHandedBack();
    expect(api.started).toEqual([]);

    fireEvent.click(within(panel).getByRole('button', { name: 'Start upload' }));
    const again = await screen.findByRole('dialog', { name: 'Delete the exported file?' });
    fireEvent.click(within(again).getByRole('button', { name: 'Start upload' }));
    await waitFor(() => expect(api.started).toHaveLength(1));
  });

  it('comes to front after a reload, and goes on from what the server holds once the same file is picked', async () => {
    const api = installApi({ current: makeImport({ bytesReceived: 8 * MIB }) });
    renderConsole();
    // Nobody opened it: the upload this user started waits for its file.
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    expect(within(panel).getByText(/This tab does not hold the file/)).toBeVisible();

    fireEvent.change(within(panel).getByLabelText('the same video file'), {
      target: { files: [videoFile('other.mp4')] },
    });
    expect(await within(panel).findByText(/not the file the upload started with/)).toBeVisible();
    expect(api.parts).toEqual([]);

    fireEvent.change(within(panel).getByLabelText('the same video file'), { target: { files: [videoFile()] } });
    await waitFor(() => expect(api.parts).toEqual([{ offset: 8 * MIB, size: MIB }]));
    // Straight from the offset the server holds: nothing it holds is sent again.
    expect(api.tried).toEqual([8 * MIB]);
  });

  it('stops sending on Pause, and the server records the pause for everyone', async () => {
    const api = installApi({ holdParts: true });
    renderConsole();
    const start = await startIntoStream();
    fireEvent.click(within(start).getByRole('button', { name: 'Start upload' }));

    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    fireEvent.click(await within(panel).findByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(api.actions).toEqual([{ action: 'pause' }]));
    expect(api.aborted).toBe(1);
    expect(await within(panel).findByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('sends another file in place of one the admin cannot take, from its first byte', async () => {
    const api = installApi({
      current: makeImport({
        state: 'paused',
        pauseReason: 'file',
        pauseMessage: 'The file is no video the admin can take: ffprobe found no picture track in it.',
        pausedIn: 'checking',
        bytesReceived: 9 * MIB,
        actions: ['replace_file', 'cancel'],
      }),
    });
    renderConsole();
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    expect(within(panel).getByText(/found no picture track/)).toBeVisible();

    fireEvent.change(within(panel).getByLabelText('another video file'), {
      target: { files: [videoFile('fixed.mp4', 2 * MIB)] },
    });
    await waitFor(() => expect(api.parts).toEqual([{ offset: 0, size: 2 * MIB }]));
    expect(api.actions).toEqual([
      { action: 'replace_file', file: { fileName: 'fixed.mp4', sizeBytes: 2 * MIB, lastModified: LAST_MODIFIED } },
    ]);
  });

  it('shows another user’s upload in the header, and cancels it once confirmed', async () => {
    const api = installApi({
      current: makeImport({
        startedBy: 'other-operator',
        startedByYou: false,
        bytesReceived: 2_359_296,
        receivingBytesPerSecond: 1_000_000,
        lastPartAt: new Date().toISOString(),
      }),
    });
    renderConsole();
    const widget = await screen.findByRole('status', { name: 'upload' });
    expect(within(widget).getByText('25% uploaded')).toBeVisible();

    fireEvent.click(within(widget).getByRole('button', { name: 'open the upload' }));
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    expect(within(panel).getByText(/other-operator’s browser sends the file/)).toBeVisible();
    expect(within(panel).getByText(/1 MB\/s · about 8 s left/)).toBeVisible();

    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel upload' }));
    const confirm = await screen.findByRole('dialog', { name: 'Cancel the upload?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel upload' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Cancel the upload?' })).toBeNull());
    await waitForPageHandedBack();
    expect(api.actions).toEqual([{ action: 'cancel' }]);
    await waitFor(() => expect(screen.queryByRole('status', { name: 'upload' })).toBeNull());
  });

  it('shows the server’s processing, quality by quality', async () => {
    installApi({
      current: makeImport({
        state: 'writing',
        bytesReceived: 9 * MIB,
        startedByYou: false,
        startedBy: 'other-operator',
        actions: ['pause', 'cancel'],
        check: {
          container: 'mov,mp4,m4a,3gp,3g2,mj2',
          videoCodec: 'hevc',
          audioCodec: 'aac',
          width: 1920,
          height: 1080,
          durationSeconds: 600,
          rotation: 0,
          frameRate: 30,
          bitrate: 5_000_000,
          transcodeReason: 'its video is HEVC, which not every browser plays.',
        },
        qualities: [
          quality({ name: 'source', label: '1080p', by: 'transcode', state: 'writing', segmentsWritten: 150 }),
          quality({ name: '360p', label: '360p', by: 'transcode', state: 'waiting', segmentsTotal: null }),
        ],
      }),
    });
    renderConsole();
    const widget = await screen.findByRole('status', { name: 'upload' });
    // The source is prepared and half written, the 360p not begun: each counts its preparing, writing and syncing.
    expect(within(widget).getByText('Processing, 25%')).toBeVisible();

    fireEvent.click(within(widget).getByRole('button', { name: 'open the upload' }));
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    const steps = within(panel).getByRole('list', { name: 'processing steps' });
    expect(within(steps).getByText(/re-encoded, writing to Swarm, 150 of 300 segments/)).toBeVisible();
    expect(within(steps).getByText('360p')).toBeVisible();
    expect(within(panel).getByText(/re-encoded: its video is HEVC/)).toBeVisible();
  });
});

describe('buying an archive stamp from the upload panel', () => {
  const NEW_STAMP = makeArchiveStamp({ batchId: ARCHIVE.old.slice(2), label: 'Bought now', roomChunks: 4_000_000 });

  /** The paused step of a 600 MiB import of two qualities whose stamp ran out of room, as the server answers it. */
  const PAUSED_FOR_STAMP = makeImport({
    file: { fileName: 'talk.mp4', sizeBytes: 600 * MIB, lastModified: LAST_MODIFIED },
    qualities: [quality({ name: 'source', state: 'done' }), quality({ name: '720p', state: 'writing' })],
    state: 'paused',
    pauseReason: 'batch',
    pauseMessage: 'The stamp has no room left for the next quality.',
    pausedAt: '2026-11-20T10:00:00.000Z',
    pausedIn: 'writing',
    bytesReceived: 600 * MIB,
    actions: ['use_stamp', 'cancel'],
  });

  it('offers to buy one beside the stamp picker when the admin offers a purchase, and not when it offers none', async () => {
    installApi();
    const { unmount } = renderConsole();
    fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
    let panel = await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' });
    expect(await within(panel).findByRole('button', { name: BUY_ARCHIVE_STAMP })).toBeEnabled();
    unmount();

    installApi({ archiveStamps: makeArchiveStamps({ stamps: [STAMP], buy: null }) });
    renderConsole();
    fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
    panel = await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' });
    await waitFor(() =>
      expect(within(panel).getByRole('combobox', { name: 'Archive stamp' })).toHaveValue(STAMP.batchId),
    );
    expect(within(panel).queryByRole('button', { name: BUY_ARCHIVE_STAMP })).toBeNull();
  });

  it('says no stamp can be written and offers to buy one, with no link to the Stamps tab', async () => {
    installApi({ archiveStamps: makeArchiveStamps() });
    renderConsole();
    fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
    const panel = await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' });
    expect(
      await within(panel).findByText('No archive stamp can be written, and the video is written onto one.'),
    ).toBeVisible();
    expect(within(panel).getByRole('button', { name: BUY_ARCHIVE_STAMP })).toBeEnabled();
    expect(within(panel).queryByRole('link', { name: /Stamps tab/ })).toBeNull();
  });

  it('opens the buy dialog on the smallest depth that holds the file in the qualities ticked', async () => {
    installApi();
    renderConsoleWithRuns(fakeFundingRuns());
    const size = 600 * MIB;
    const panel = await startIntoStream(largeVideoFile(size));
    for (const name of ['720p', '480p', '360p']) fireEvent.click(within(panel).getByRole('checkbox', { name }));
    const depth = archiveBuyQuote({
      chunks: chunksEstimate(size, ['source']),
      days: 30,
      postage: POSTAGE,
    }).defaultDepth;
    // A depth deeper than the shallowest, so the estimate is what the dialog starts on.
    expect(depth).toBeGreaterThan(17);

    fireEvent.click(within(panel).getByRole('button', { name: BUY_ARCHIVE_STAMP }));
    const dialog = await screen.findByRole('dialog', { name: BUY_ARCHIVE_STAMP });
    expect(within(dialog).getByRole('radio', { name: `Depth ${depth}` })).toBeChecked();
    expect(within(dialog).queryByRole('radio', { name: `Depth ${depth! - 1}` })).toBeNull();
    expect(within(dialog).getByText(/This recording needs/)).toBeVisible();
  });

  it('starts a funding run that buys a stamp of its own and holds nothing', async () => {
    installApi();
    const runs = fakeFundingRuns();
    renderConsoleWithRuns(runs);
    const panel = await startIntoStream();
    fireEvent.click(within(panel).getByRole('button', { name: BUY_ARCHIVE_STAMP }));
    const dialog = await screen.findByRole('dialog', { name: BUY_ARCHIVE_STAMP });
    const depth = archiveBuyQuote({
      chunks: chunksEstimate(9 * MIB, ['source', '720p', '480p', '360p']),
      days: 30,
      postage: POSTAGE,
    }).defaultDepth;

    fireEvent.click(within(dialog).getByRole('button', { name: START_WIZARD }));
    await waitFor(() => expect(runs.start).toHaveBeenCalledTimes(1));
    expect(startedWith(runs)).toEqual({
      choice: { kind: 'archive_stamp', depth, days: 30, label: null },
      title: BUY_ARCHIVE_STAMP,
      needs: [],
    });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: BUY_ARCHIVE_STAMP })).toBeNull());
  });

  it('reads the stamps again when a run moves on, keeps what it shows meanwhile, and picks the new stamp', async () => {
    const api = installApi({ archiveStamps: makeArchiveStamps() });
    const { moveOn } = renderConsoleWithRuns(fakeFundingRuns());
    fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
    const panel = await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' });
    await within(panel).findByText(/No archive stamp can be written/);
    const reads = api.stampReads;

    api.archiveStamps = makeArchiveStamps({ stamps: [NEW_STAMP] });
    moveOn();
    // Until the answer comes, the panel shows what it showed, and no spinner.
    expect(within(panel).queryByRole('progressbar', { name: 'reading the archive stamps' })).toBeNull();
    expect(within(panel).getByText(/No archive stamp can be written/)).toBeVisible();

    await waitFor(() =>
      expect(within(panel).getByRole('combobox', { name: 'Archive stamp' })).toHaveValue(NEW_STAMP.batchId),
    );
    expect(api.stampReads).toBe(reads + 1);
  });

  it('offers to buy one at a paused upload’s stamp step, on the depth that holds the whole recording', async () => {
    installApi({ current: PAUSED_FOR_STAMP });
    renderConsoleWithRuns(fakeFundingRuns());
    const depth = archiveBuyQuote({
      chunks: chunksEstimate(600 * MIB, ['source', '720p']),
      days: 30,
      postage: POSTAGE,
    }).defaultDepth!;
    // Deeper than the shallowest, so the estimate is what the dialog starts on.
    expect(depth).toBeGreaterThan(17);

    fireEvent.click(screen.getByRole('button', { name: 'open the stream upload' }));
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    fireEvent.click(await within(panel).findByRole('button', { name: BUY_ARCHIVE_STAMP }));
    const dialog = await screen.findByRole('dialog', { name: BUY_ARCHIVE_STAMP });
    expect(within(dialog).getByRole('radio', { name: `Depth ${depth}` })).toBeChecked();
    expect(within(dialog).queryByRole('radio', { name: `Depth ${depth - 1}` })).toBeNull();
    expect(within(dialog).getByText(/This recording needs/)).toBeVisible();
  });
});

describe('publishing when done', () => {
  /** The import once done, as the server answers it, with the choice made at its start and the stream's status. */
  function doneImport(overrides: Partial<ImportSummary> = {}): ImportSummary {
    return makeImport({
      state: 'done',
      bytesReceived: 9 * MIB,
      finishedAt: '2026-11-20T11:00:00.000Z',
      actions: ['dismiss'],
      qualities: [quality({ state: 'done', segmentsWritten: 300 })],
      ...overrides,
    });
  }

  /** Opens the panel from the header's widget, and answers the panel and the widget. */
  async function openFromWidget() {
    const widget = await screen.findByRole('status', { name: 'upload' });
    fireEvent.click(within(widget).getByRole('button', { name: 'open the upload' }));
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    return { panel, widget };
  }

  it('sends the choice once the box is ticked, and says while the upload runs that it is published when done', async () => {
    const api = installApi({ holdParts: true });
    renderConsole();
    const start = await startIntoStream();
    const box = within(start).getByRole('checkbox', { name: 'Publish when done' });
    expect(box).toHaveAccessibleDescription(/Lists it in the catalogue as soon as the video is on Swarm/);
    fireEvent.click(box);
    fireEvent.click(within(start).getByRole('button', { name: 'Start upload' }));

    await waitFor(() => expect(api.started).toHaveLength(1));
    expect(api.started[0]!.publishWhenDone).toBe(true);
    const panel = await screen.findByRole('dialog', { name: '“Workshop recording”' });
    expect(within(panel).getByText('Published when done')).toBeVisible();
    const widget = screen.getByRole('status', { name: 'upload', hidden: true });
    expect(within(widget).getByText(/· Published when done$/)).toBeInTheDocument();
  });

  it('says the stream is published once the upload is done and the stream is listed', async () => {
    installApi({ current: doneImport({ publishWhenDone: true, streamStatus: 'vod' }) });
    renderConsole();
    const { panel, widget } = await openFromWidget();
    expect(within(panel).getByText('Published')).toBeVisible();
    expect(within(panel).queryByText(/Not published/)).toBeNull();
    expect(within(widget).getByText('Uploaded · Published')).toBeInTheDocument();
  });

  it('says the stream is not published, with a link to its page, when it is done and not listed', async () => {
    installApi({ current: doneImport({ publishWhenDone: true, streamStatus: 'draft' }) });
    renderConsole();
    const { panel, widget } = await openFromWidget();
    const alert = within(panel).getByRole('alert');
    expect(alert).toHaveTextContent('Not published: publish it on its page.');
    expect(within(alert).getByRole('link', { name: 'its page' })).toHaveAttribute('href', `/streams/${STREAM_ID}`);
    expect(within(widget).getByText('Uploaded · Not published: publish it on its page')).toBeInTheDocument();
  });

  it('says nothing of publishing when the start left the choice out', async () => {
    installApi({ current: doneImport({ streamStatus: 'draft' }) });
    renderConsole();
    const { panel, widget } = await openFromWidget();
    expect(within(panel).queryByText(/Published|Not published/)).toBeNull();
    expect(within(widget).getByText('Uploaded')).toBeInTheDocument();
  });
});

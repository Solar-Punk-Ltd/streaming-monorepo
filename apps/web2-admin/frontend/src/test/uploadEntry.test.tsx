import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IMPORT_PART_MAX_BYTES,
  type ImportOptionsResponse,
  type ImportStartRequest,
  type ImportSummary,
  type Stream,
} from '@streaming-monorepo/web2-admin-common';

import { JobProviders } from '../components/Jobs';
import { UploadPanel } from '../components/upload/UploadPanel';
import { StreamDetailsPage } from '../pages/StreamDetailsPage';
import { StreamsPage } from '../pages/StreamsPage';
import { makeArchiveStamp, makeArchiveStamps } from './fundingFixtures';
import { jsonError, jsonOk, makeStream, renderWithProviders, waitForPageHandedBack } from './helpers';

const NEW_ID = '7b6a5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d';
const IMPORT_ID = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f';
const STAMP = makeArchiveStamp();
const BUSY = 'The export of "Opening keynote" (720p) is under way, started by other-operator. One job runs at a time.';

/**
 * The API as the Streams page and the upload panel use it. "Upload a video" creates the upload stream, which the
 * list then holds; the start of its import is accepted or refused as `refuseStart` says. Every write is recorded in
 * order, and anything else answers 404.
 */
function installApi({ refuseStart }: { refuseStart: boolean }) {
  const streams: Stream[] = [makeStream({ title: 'Opening keynote', status: 'vod', manifestIndex: 3 })];
  const writes: string[] = [];
  const reads: string[] = [];
  const started: ImportStartRequest[] = [];
  let current: ImportSummary | null = null;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://admin.test');
      const path = url.pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method !== 'GET') writes.push(`${method} ${path}`);
      else reads.push(path);
      const created = streams.find((stream) => stream.id === NEW_ID);

      // A copy: the page must read the list again to see a stream made after its first read.
      if (path === '/api/streams' && method === 'GET') return jsonOk({ streams: [...streams] });
      if (path === '/api/streams/upload' && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { title: string };
        streams.unshift(makeStream({ id: NEW_ID, title: body.title, stageId: null, upload: true }));
        return jsonOk(streams[0], 201);
      }
      if (path === `/api/streams/${NEW_ID}` && method === 'GET' && created) return jsonOk(created);
      if (path === `/api/streams/${NEW_ID}/import` && method === 'GET' && created) {
        const options: ImportOptionsResponse = {
          streamId: NEW_ID,
          title: created.title,
          refusal: null,
          current,
          maxBytes: null,
          partMaxBytes: IMPORT_PART_MAX_BYTES,
          // As the API offers them: the file's own quality and every rung under the tallest.
          qualities: [
            { name: 'source', label: 'Source', required: true },
            { name: '720p', label: '720p', required: false },
            { name: '480p', label: '480p', required: false },
            { name: '360p', label: '360p', required: false },
          ],
          replacesExport: false,
        };
        return jsonOk(options);
      }
      if (path === `/api/streams/${NEW_ID}/import` && method === 'POST') {
        if (refuseStart) return jsonError(409, { error: 'import_refused', problem: 'busy', message: BUSY });
        const start = JSON.parse(String(init?.body)) as ImportStartRequest;
        started.push(start);
        current = {
          id: IMPORT_ID,
          streamId: NEW_ID,
          streamTitle: created?.title ?? '',
          file: start.file,
          batchId: start.batchId,
          batchLabel: STAMP.label,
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
          actions: ['pause', 'cancel'],
          publishWhenDone: start.publishWhenDone ?? false,
          streamStatus: 'draft',
        };
        return jsonOk(current, 201);
      }
      if (path === `/api/import/${IMPORT_ID}/file` && method === 'PUT' && current) {
        const part = init?.body as Blob;
        const bytesReceived = Number(url.searchParams.get('offset')) + part.size;
        const whole = bytesReceived >= current.file.sizeBytes;
        current = { ...current, bytesReceived, state: whole ? 'checking' : 'receiving' };
        return jsonOk({ bytesReceived });
      }
      if (path === '/api/import') return jsonOk({ import: current });
      if (path === '/api/export') return jsonOk({ export: null });
      if (path === '/api/archive') return jsonOk({ archive: null });
      if (path === '/api/archive/stamps') return jsonOk(makeArchiveStamps({ stamps: [STAMP] }));
      if (path === '/api/config') {
        return jsonOk({ feed: { owner: 'abc', topic: 'swarm-stream', topicHex: 'ff' }, viewerBaseUrl: null });
      }
      return jsonError(404, { error: 'not_found' });
    }),
  );
  return { writes, reads, started };
}

function renderConsole() {
  return renderWithProviders(
    <JobProviders>
      <Routes>
        <Route path="/" element={<StreamsPage />} />
        <Route path="/streams/:id" element={<StreamDetailsPage />} />
      </Routes>
      <UploadPanel />
    </JobProviders>,
  );
}

/** "Upload a video" on the Streams page, a title and a file, and Start upload. */
async function uploadAVideo() {
  await screen.findByText('Opening keynote');
  fireEvent.click(screen.getByRole('button', { name: 'Upload a video' }));
  const panel = await screen.findByRole('dialog', { name: 'Upload a video' });
  fireEvent.change(within(panel).getByRole('textbox', { name: /Title/ }), { target: { value: 'Workshop clip' } });
  fireEvent.change(within(panel).getByRole('textbox', { name: /Description/ }), { target: { value: 'A short clip.' } });
  const file = new File([new Uint8Array(1024)], 'clip.mp4', { type: 'video/mp4', lastModified: 1_700_000_000_000 });
  fireEvent.change(within(panel).getByLabelText('video file'), { target: { files: [file] } });
  await waitFor(() => expect(within(panel).getByRole('button', { name: 'Start upload' })).toBeEnabled());
  fireEvent.click(within(panel).getByRole('button', { name: 'Start upload' }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('"Upload a video" on the Streams page', () => {
  it('creates the upload stream, then starts the import into it and sends the file', async () => {
    const api = installApi({ refuseStart: false });
    renderConsole();
    await uploadAVideo();

    await waitFor(() => expect(api.writes).toContain(`PUT /api/import/${IMPORT_ID}/file`));
    expect(api.writes.slice(0, 2)).toEqual(['POST /api/streams/upload', `POST /api/streams/${NEW_ID}/import`]);
    // The stream's own options were read between the two, at the start.
    expect(api.reads).toContain(`/api/streams/${NEW_ID}/import`);
    expect(api.started[0]).toMatchObject({
      batchId: STAMP.batchId,
      qualities: ['source', '720p', '480p', '360p'],
    });
    expect(await screen.findByRole('dialog', { name: '“Workshop clip”' })).toBeInTheDocument();
  });

  it('leaves the draft when the start is refused, and its page offers Upload', async () => {
    const api = installApi({ refuseStart: true });
    renderConsole();
    await uploadAVideo();

    // The refusal is said, and the panel stays open on the stream just made, to start again from there.
    expect(await screen.findByText(BUSY)).toBeInTheDocument();
    const panel = await screen.findByRole('dialog', { name: 'Upload into “Workshop clip”' });
    expect(api.writes).toEqual(['POST /api/streams/upload', `POST /api/streams/${NEW_ID}/import`]);

    fireEvent.click(within(panel).getByRole('button', { name: 'close the dialog' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: /Workshop clip/ })).toBeNull());
    await waitForPageHandedBack();

    // The draft is on the list, read again once it was made.
    const row = await screen.findByRole('row', { name: /Workshop clip/ });
    fireEvent.click(within(row).getByRole('button', { name: 'Details' }));
    const card = await screen.findByRole('region', { name: 'upload' });
    expect(within(card).getByRole('button', { name: 'Upload' })).toBeInTheDocument();
  });
});

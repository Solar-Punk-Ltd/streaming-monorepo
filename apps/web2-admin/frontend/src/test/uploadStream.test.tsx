import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPLOAD_STREAM_REFUSALS, type Stream } from '@streaming-monorepo/web2-admin-common';

import { JobProviders } from '../components/Jobs';
import { UPLOAD_STREAM_EMPTY } from '../components/upload/UploadStreamCard';
import { UploadPanel } from '../components/upload/UploadPanel';
import { StreamDetailsPage } from '../pages/StreamDetailsPage';
import { StreamFormPage } from '../pages/StreamFormPage';
import { makeArchiveStamps } from './fundingFixtures';
import { jsonError, jsonOk, makeStream, renderWithProviders } from './helpers';

const ID = '3c2b1a09-8f7e-4d6c-9b5a-0f1e2d3c4b5a';

function uploadStream(overrides: Partial<Stream> = {}): Stream {
  return makeStream({ id: ID, title: 'Workshop recording', stageId: null, upload: true, ...overrides });
}

/**
 * The API as an upload stream's page reads it. The page must not ask for ingest details, which an upload stream has
 * none of: every such read is counted.
 */
function installApi(stream: Stream) {
  const reads = { ingest: 0, puts: [] as Record<string, unknown>[] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), 'http://admin.test').pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (path === `/api/streams/${ID}` && method === 'GET') return jsonOk(stream);
      if (path === `/api/streams/${ID}` && method === 'PUT') {
        reads.puts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return jsonOk(stream);
      }
      if (path === `/api/streams/${ID}/ingest`) {
        reads.ingest += 1;
        return jsonOk({});
      }
      if (path === '/api/streams') return jsonOk({ streams: [stream] });
      if (path === '/api/config') {
        return jsonOk({ feed: { owner: 'abc', topic: 'swarm-stream', topicHex: 'ff' }, viewerBaseUrl: null });
      }
      if (path === '/api/import') return jsonOk({ import: null });
      if (path === '/api/export') return jsonOk({ export: null });
      if (path === '/api/archive') return jsonOk({ archive: null });
      if (path === '/api/archive/stamps') return jsonOk(makeArchiveStamps());
      if (path === `/api/streams/${ID}/import`) {
        return jsonOk({
          streamId: ID,
          title: stream.title,
          refusal: null,
          current: null,
          maxBytes: null,
          partMaxBytes: 8 * 1024 * 1024,
          qualities: [{ name: 'source', label: 'The file’s own quality', required: true }],
          replacesExport: false,
        });
      }
      // Anything else this page reads, such as a recording's archive options, is not what these tests are about.
      return jsonError(404, { error: 'not_found' });
    }),
  );
  return reads;
}

function renderPage() {
  return renderWithProviders(
    <JobProviders>
      <Routes>
        <Route path="/streams/:id" element={<StreamDetailsPage />} />
      </Routes>
      <UploadPanel />
    </JobProviders>,
    { route: `/streams/${ID}` },
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('an upload stream’s page', () => {
  it('offers Upload where the encoder details are, and shows no encoder details, key or test', async () => {
    const reads = installApi(uploadStream());
    renderPage();

    const card = await screen.findByRole('region', { name: 'upload' });
    expect(within(card).getByText(UPLOAD_STREAM_EMPTY)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Test this setup' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Finalize/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/OBS/)).not.toBeInTheDocument();
    expect(reads.ingest).toBe(0);
    const stage = screen.getByText('Stage').parentElement as HTMLElement;
    expect(within(stage).getByText('None: an uploaded video')).toBeVisible();

    fireEvent.click(within(card).getByRole('button', { name: 'Upload' }));
    expect(await screen.findByRole('dialog', { name: 'Upload into “Workshop recording”' })).toBeInTheDocument();
  });

  it('cannot be published until it holds its video, and says so', async () => {
    installApi(uploadStream());
    renderPage();
    await screen.findByRole('region', { name: 'upload' });
    expect(screen.getByRole('button', { name: 'Publish' })).toBeDisabled();
    expect(screen.getByText(UPLOAD_STREAM_REFUSALS.publish)).toBeVisible();
  });

  it('is published as any recording once it holds its video, with no stage', async () => {
    installApi(uploadStream({ manifestIndex: 0, durationSeconds: 600 }));
    renderPage();
    await screen.findByRole('heading', { name: 'Workshop recording' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish' })).toBeEnabled());
    expect(screen.queryByRole('region', { name: 'upload' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Pick the stage/)).not.toBeInTheDocument();
  });
});

describe('an upload stream’s edit form', () => {
  it('shows no stage picker and saves without a stage', async () => {
    const reads = installApi(uploadStream());
    renderWithProviders(
      <Routes>
        <Route path="/edit/:id" element={<StreamFormPage />} />
        <Route path="/streams/:id" element={<div>details page</div>} />
      </Routes>,
      { route: `/edit/${ID}` },
    );
    expect(await screen.findByLabelText('Stream Name *')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Stage' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Update Stream' }));
    await waitFor(() => expect(reads.puts).toHaveLength(1));
    expect(reads.puts[0]).not.toHaveProperty('stageId');
  });
});

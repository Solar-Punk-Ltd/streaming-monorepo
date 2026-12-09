/**
 * The layout an uploaded video's recording is written in, pinned to the stack's own: the rung topics and the master
 * text below are what the uploader's `rungTopicFor` and the shared `buildMasterPlaylist` produced for these inputs, and
 * the recording playlist is the uploader's `buildVODManifest` form for a first session with no gap and no seam
 * (`apps/hls-stream/packages/stream-uploader/concepts.md`, "The manifest contract"). `pnpm test`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseRecordingPlaylist } from '../../src/domain/export/playlist.js';
import {
  buildMasterPlaylist,
  buildRecordingPlaylist,
  durationOf,
  extinf,
  rungTopicFor,
} from '../../src/domain/import/recordingLayout.js';

const GROUP = '3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607';
const OWNER = '1234567890abcdef1234567890abcdef12345678';
const REF = (n: number) => n.toString(16).padStart(64, '0');

describe('recordingLayout', () => {
  it('derives a quality’s topic as the uploader does', () => {
    assert.equal(rungTopicFor(GROUP, '1080p'), '553b6b89-f188-5e02-89e8-4df693f48d33');
    assert.equal(rungTopicFor(GROUP, '720p'), 'edf14973-53c3-5249-937d-03234f30513a');
    assert.equal(rungTopicFor(GROUP, '480p'), '4e7f9766-7272-5550-bc6c-c2cbd45919c6');
    assert.equal(rungTopicFor(GROUP, '360p'), '552f80c9-ca57-545b-84a2-341eb3a4b512');
    assert.throws(() => rungTopicFor('not-a-uuid', '720p'));
  });

  it('writes the master as the shared builder does, lowest first', () => {
    const master = buildMasterPlaylist(OWNER, [
      { width: 1280, height: 720, topic: rungTopicFor(GROUP, '720p'), bandwidth: 3000000, avgBandwidth: 2500000 },
      { width: 640, height: 360, topic: rungTopicFor(GROUP, '360p'), bandwidth: 812345.6, avgBandwidth: 700000.4 },
    ]);
    assert.equal(
      master,
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=812346,AVERAGE-BANDWIDTH=700000,RESOLUTION=640x360\n' +
        'swarm://1234567890abcdef1234567890abcdef12345678/552f80c9-ca57-545b-84a2-341eb3a4b512\n' +
        '#EXT-X-STREAM-INF:BANDWIDTH=3000000,AVERAGE-BANDWIDTH=2500000,RESOLUTION=1280x720\n' +
        'swarm://1234567890abcdef1234567890abcdef12345678/edf14973-53c3-5249-937d-03234f30513a\n',
    );
  });

  it('writes a recording playlist in the uploader’s form, dated from the anchor', () => {
    const anchor = Date.UTC(2026, 0, 1, 12, 0, 0);
    const text = buildRecordingPlaylist(
      [
        { reference: REF(1), seconds: 2 },
        { reference: REF(2), seconds: 2.0334 },
        { reference: REF(3), seconds: 1.5 },
      ],
      anchor,
    );
    assert.equal(
      text,
      [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:3',
        '#EXT-X-PLAYLIST-TYPE:VOD',
        '#EXT-X-MEDIA-SEQUENCE:0',
        '',
        '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T12:00:00.000Z',
        '#EXTINF:2,',
        REF(1),
        '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T12:00:02.000Z',
        '#EXTINF:2.0334,',
        REF(2),
        '#EXT-X-PROGRAM-DATE-TIME:2026-01-01T12:00:04.033Z',
        '#EXTINF:1.5,',
        REF(3),
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'),
    );
    const parsed = parseRecordingPlaylist(text);
    assert.deepEqual(
      parsed.segments.map((segment) => segment.reference),
      [REF(1), REF(2), REF(3)],
    );
    assert.equal(parsed.durationSeconds, 5.5334);
  });

  it('writes an #EXTINF with up to six decimals and no trailing zeros, as the uploader’s buildExtinf', () => {
    assert.equal(extinf(2), '#EXTINF:2,');
    assert.equal(extinf(2.5), '#EXTINF:2.5,');
    assert.equal(extinf(1 / 3), '#EXTINF:0.333333,');
    assert.equal(extinf(0.0000001), '#EXTINF:0,');
    assert.equal(extinf(1e-7 + 3), '#EXTINF:3,');
  });

  it('refuses an empty playlist or one with no anchor', () => {
    assert.throws(() => buildRecordingPlaylist([], 0));
    assert.throws(() => buildRecordingPlaylist([{ reference: REF(1), seconds: 2 }], Number.NaN));
  });

  it('sums the media a playlist lasts', () => {
    assert.equal(
      durationOf([
        { reference: REF(1), seconds: 2 },
        { reference: REF(2), seconds: 1.5 },
      ]),
      3.5,
    );
  });
});

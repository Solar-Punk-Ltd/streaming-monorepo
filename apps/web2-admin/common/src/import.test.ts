import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  IMPORT_ACTIVE_STATES,
  IMPORT_PART_MAX_BYTES,
  IMPORT_PATH,
  IMPORT_SOURCE_QUALITY,
  importActionPath,
  importChunksEstimate,
  importFilePath,
  importHoldsPlace,
  importPartSearch,
  importPauseNeedsDecision,
  importRungsUnder,
  importStreamListed,
  importTopRung,
  sameImportFile,
  streamImportPath,
  takesImport,
  UPLOAD_STREAMS_PATH,
  type ImportStartRequest,
} from './import.js';

describe('the import paths', () => {
  it('sit under the stream and under the one import', () => {
    assert.equal(UPLOAD_STREAMS_PATH, '/api/streams/upload');
    assert.equal(streamImportPath('a b'), '/api/streams/a%20b/import');
    assert.equal(importFilePath('7'), `${IMPORT_PATH}/7/file`);
    assert.equal(importActionPath('7'), `${IMPORT_PATH}/7/actions`);
    assert.equal(importPartSearch(4194304), '?offset=4194304');
    assert.equal(IMPORT_PART_MAX_BYTES, 4194304);
  });
});

describe('the place an import holds', () => {
  it('is held in every state but done', () => {
    for (const state of IMPORT_ACTIVE_STATES) assert.equal(importHoldsPlace(state), true);
    assert.equal(importHoldsPlace('done'), false);
    assert.equal(IMPORT_ACTIVE_STATES.includes('done'), false);
  });

  it("asks for a decision on every pause but a user's own", () => {
    assert.equal(importPauseNeedsDecision(null), false);
    assert.equal(importPauseNeedsDecision('user'), false);
    assert.equal(importPauseNeedsDecision('file'), true);
    assert.equal(importPauseNeedsDecision('batch'), true);
  });
});

describe('the file and its qualities', () => {
  it('knows a file picked again by its name, size and last change', () => {
    const started = { fileName: 'talk.mp4', sizeBytes: 10, lastModified: 5 };
    assert.equal(sameImportFile(started, { ...started }), true);
    assert.equal(sameImportFile(started, { ...started, sizeBytes: 11 }), false);
    assert.equal(sameImportFile(started, { ...started, lastModified: null }), false);
  });

  it("offers the rungs under the file's top rung, tallest first", () => {
    assert.equal(importTopRung(1920, 1080).name, '1080p');
    assert.equal(importTopRung(3840, 2160).name, '1080p');
    assert.equal(importTopRung(1280, 720).name, '720p');
    assert.equal(importTopRung(720, 1280).name, '1080p');
    assert.equal(importTopRung(320, 240).name, '360p');
    assert.deepEqual(importRungsUnder(1920, 1080), ['720p', '480p', '360p']);
    assert.deepEqual(importRungsUnder(1280, 720), ['480p', '360p']);
    assert.deepEqual(importRungsUnder(640, 360), []);
    assert.equal(IMPORT_SOURCE_QUALITY, 'source');
  });

  it('bounds the chunks a quality takes from its bytes and segments', () => {
    assert.equal(importChunksEstimate(0, 0), 0);
    assert.equal(importChunksEstimate(4096, 1), 3);
    assert.equal(importChunksEstimate(4096 * 1000, 10), 1263);
  });

  it('takes an import on an upload stream without a recording alone', () => {
    assert.equal(takesImport({ upload: true, manifestIndex: null }), true);
    assert.equal(takesImport({ upload: true }), true);
    assert.equal(takesImport({ upload: true, manifestIndex: 0 }), false);
    assert.equal(takesImport({ manifestIndex: null }), false);
  });
});

describe('publishing when done', () => {
  it('takes the choice in a start, and leaves it out by default', () => {
    const file = { fileName: 'talk.mp4', sizeBytes: 4096, lastModified: null };
    const byHand: ImportStartRequest = { file, batchId: 'a'.repeat(64), qualities: ['source'] };
    const whenDone: ImportStartRequest = { ...byHand, publishWhenDone: true };
    assert.equal(byHand.publishWhenDone, undefined);
    assert.equal(whenDone.publishWhenDone, true);
  });

  it('counts a stream as listed once it is published, live or recorded, and not as a draft or while publishing', () => {
    assert.equal(importStreamListed('draft'), false);
    assert.equal(importStreamListed('publishing'), false);
    assert.equal(importStreamListed('published'), true);
    assert.equal(importStreamListed('live'), true);
    assert.equal(importStreamListed('vod'), true);
  });
});

import {
  EXPORT_ACTIVE_STATES,
  IMPORT_LADDER,
  IMPORT_SOURCE_QUALITY,
  importChunksEstimate,
  importPauseNeedsDecision,
  importRungsUnder,
  importStreamListed,
  sameImportFile,
  type ArchiveJobSummary,
  type ExportSummary,
  type ImportFile,
  type ImportQuality,
  type ImportQualityOption,
  type ImportState,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';

import { formatBytes } from '../export/exportText';

/** The name of the Streams page's entry. */
export const UPLOAD_ENTRY_LABEL = 'Upload a video';

/** The states in which the server works on a file it holds whole. */
const PROCESSING_STATES: readonly ImportState[] = ['checking', 'preparing', 'writing', 'verifying'];

export function isProcessing(state: ImportState): boolean {
  return PROCESSING_STATES.includes(state);
}

/**
 * What a start can name before the file is known, as `GET /api/streams/:id/import` offers it: the file's own quality,
 * always written, and every rung under the tallest, tallest first. The check drops a rung that is not under the
 * file's. The panel offers these for a new upload stream, whose options can be read only once it exists.
 */
export const DEFAULT_IMPORT_QUALITIES: readonly ImportQualityOption[] = (() => {
  const tallest = IMPORT_LADDER[IMPORT_LADDER.length - 1];
  return [
    { name: IMPORT_SOURCE_QUALITY, label: 'Source', required: true },
    ...importRungsUnder(tallest.width, tallest.height).map((name) => ({ name, label: name, required: false })),
  ];
})();

/** Today in the browser's own calendar, as a date field holds it: `2026-11-30`. */
export function todayValue(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/**
 * A video's date, as a date field holds it, as the instant the API keeps: noon in UTC of that day, so the day reads
 * the same in every time zone. Null for a value that is no date.
 */
export function videoDateToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T12:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value ? null : date.toISOString();
}

/** A rate as the panel shows it: `4.2 MB/s`, `850 kB/s`. Null without one. */
export function formatRate(bytesPerSecond: number | null | undefined): string | null {
  if (bytesPerSecond === null || bytesPerSecond === undefined || !(bytesPerSecond > 0)) return null;
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** A stretch of time as the panel shows it: `45 s`, `3 min`, `1 h 4 min`. Null when it cannot be told. */
export function formatSpan(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.ceil(seconds);
  if (total < 60) return `${total} s`;
  const hours = Math.floor(total / 3600);
  const minutes = Math.ceil((total % 3600) / 60);
  if (hours === 0) return `${minutes} min`;
  return minutes > 0 ? `${hours} h ${minutes} min` : `${hours} h`;
}

/** How long sending the rest takes at `bytesPerSecond`, in seconds, or null without a rate. */
export function secondsLeft(sizeBytes: number, bytesReceived: number, bytesPerSecond: number | null): number | null {
  if (bytesPerSecond === null || !(bytesPerSecond > 0)) return null;
  return Math.max(0, sizeBytes - bytesReceived) / bytesPerSecond;
}

/** How much of the file the server holds, 0 to 100, rounded down so 100 means all of it. */
export function percentReceived(sizeBytes: number, bytesReceived: number): number {
  if (sizeBytes <= 0) return 0;
  return Math.min(100, Math.floor((bytesReceived / sizeBytes) * 100));
}

/** `120 MB of 2.1 GB (5%)`. */
export function receivedLine(sizeBytes: number, bytesReceived: number): string {
  return `${formatBytes(bytesReceived)} of ${formatBytes(sizeBytes)} (${percentReceived(sizeBytes, bytesReceived)}%)`;
}

/** Whether the import paused for a decision someone has to make. */
export function importNeedsDecision(current: ImportSummary): boolean {
  return current.state === 'paused' && importPauseNeedsDecision(current.pauseReason);
}

/** A quality as the panel names it: the rung's name, or the file's own quality before the check named it. */
export function qualityName(quality: ImportQuality): string {
  return quality.label ?? (quality.name === IMPORT_SOURCE_QUALITY ? 'Source' : quality.name);
}

/** The quality being prepared or written now, or null. */
export function qualityAtWork(current: ImportSummary): ImportQuality | null {
  return current.qualities.find((quality) => quality.state === 'preparing' || quality.state === 'writing') ?? null;
}

/**
 * How far one quality is, 0 to 100, or null while that is unknown: the seconds of video ffmpeg is through while it
 * prepares, the segments posted while it is written, the chunks synced while it is verified.
 */
export function qualityPercent(quality: ImportQuality, durationSeconds: number | null): number | null {
  const share = (done: number, total: number | null) =>
    total && total > 0 ? Math.min(100, Math.floor((done / total) * 100)) : null;
  switch (quality.state) {
    case 'waiting':
      return 0;
    case 'preparing':
      return share(quality.preparedSeconds, durationSeconds);
    case 'writing':
      return share(quality.segmentsWritten, quality.segmentsTotal);
    case 'verifying':
      return share(quality.chunksSynced, quality.chunksPosted);
    case 'done':
      return 100;
  }
}

/** One line for a quality: how it is made and where it stands. */
export function qualityLine(quality: ImportQuality, durationSeconds: number | null): string {
  const by = quality.by === 'copy' ? 'copied' : quality.by === 'transcode' ? 're-encoded' : null;
  const percent = qualityPercent(quality, durationSeconds);
  const state = {
    waiting: 'waiting',
    preparing: `preparing${percent === null ? '' : `, ${percent}%`}`,
    writing: `writing to Swarm${quality.segmentsTotal ? `, ${quality.segmentsWritten} of ${quality.segmentsTotal} segments` : ''}`,
    verifying: `reaching Swarm${percent === null ? '' : `, ${percent}% synced`}`,
    done: 'on Swarm',
  }[quality.state];
  return by ? `${by}, ${state}` : state;
}

/** How far the server's work is, 0 to 100, across the qualities, or null before the check. */
export function processingPercent(current: ImportSummary): number | null {
  if (current.state === 'checking' || current.qualities.length === 0) return null;
  const duration = current.check?.durationSeconds ?? null;
  // Each quality counts for its preparing, its writing and its syncing alike.
  let sum = 0;
  for (const quality of current.qualities) {
    const percent = qualityPercent(quality, duration) ?? 0;
    const step = { waiting: 0, preparing: 0, writing: 1, verifying: 2, done: 3 }[quality.state];
    sum += quality.state === 'done' ? 3 : step + percent / 100;
  }
  return Math.min(100, Math.floor((sum / (current.qualities.length * 3)) * 100));
}

/** One line for the panel: where the import stands. */
export function importStatusLine(current: ImportSummary): string {
  switch (current.state) {
    case 'receiving':
      return `Uploading: ${receivedLine(current.file.sizeBytes, current.bytesReceived)}.`;
    case 'checking':
      return 'Processing: checking the file.';
    case 'preparing':
    case 'writing': {
      const quality = qualityAtWork(current);
      const what = current.state === 'preparing' ? 'preparing' : 'writing to Swarm';
      return `Processing: ${what}${quality ? ` ${qualityName(quality)}` : ''}.`;
    }
    case 'verifying':
      return 'Processing: waiting for every chunk to reach Swarm.';
    case 'paused':
      return current.pauseMessage ?? 'Paused.';
    case 'done':
      return `The video is in “${current.streamTitle}”.`;
  }
}

/** The start view's box: the stream is published once the import is done. */
export const PUBLISH_WHEN_DONE_LABEL = 'Publish when done';

/** Said under the box. */
export const PUBLISH_WHEN_DONE_HELP =
  'Lists it in the catalogue as soon as the video is on Swarm. Left unticked, it waits as a draft for Publish on its page.';

/** Said while an import whose start chose to publish when done runs. */
export const PUBLISHED_WHEN_DONE = 'Published when done';

/** Said once done, while the stream is on the catalogue. */
export const PUBLISHED = 'Published';

/** Said once done, while the publish is on its way. */
export const PUBLISHING = 'Publishing';

/** Said once done when the stream is not on the catalogue: the publish failed, or a restart came before it. */
export const NOT_PUBLISHED = 'Not published: publish it on its page';

/**
 * What the panel and the widget say of the choice to publish when done: while the import runs, that it will be; once
 * done, whether the stream is on the catalogue, by its status. Null when the start left the choice out.
 */
export function publishLine(current: ImportSummary): string | null {
  if (!current.publishWhenDone) return null;
  if (current.state !== 'done') return PUBLISHED_WHEN_DONE;
  if (importStreamListed(current.streamStatus)) return PUBLISHED;
  return current.streamStatus === 'publishing' ? PUBLISHING : NOT_PUBLISHED;
}

/** A short line for the widget. A file that stopped arriving says how long it has waited. */
export function importWidgetLine(current: ImportSummary, bytesReceived: number, waiting: string | null): string {
  switch (current.state) {
    case 'receiving':
      return waiting
        ? `Waiting for the file for ${waiting}`
        : `${percentReceived(current.file.sizeBytes, bytesReceived)}% uploaded`;
    case 'checking':
      return 'Checking the file';
    case 'preparing':
    case 'writing':
    case 'verifying': {
      const percent = processingPercent(current);
      return percent === null ? 'Processing' : `Processing, ${percent}%`;
    }
    case 'paused':
      return importNeedsDecision(current) ? 'Paused: needs a decision' : 'Paused';
    case 'done':
      return 'Uploaded';
  }
}

/** A part counts as late after this long, and the panel and the widget say how long the import has waited. */
export const PART_LATE_MS = 30_000;

/** How long a receiving import has waited for a part, once that is longer than {@link PART_LATE_MS}, or null. */
export function waitingFor(current: ImportSummary, now: number): string | null {
  if (current.state !== 'receiving') return null;
  const last = Date.parse(current.lastPartAt ?? current.startedAt);
  if (!Number.isFinite(last) || now - last < PART_LATE_MS) return null;
  return formatSpan((now - last) / 1000);
}

/** What the Resume button says, by why the import paused. */
export function resumeLabel(current: ImportSummary): string {
  return current.pauseReason === 'user' ? 'Resume' : 'Try again';
}

/**
 * Why no upload can start because an export or an archive holds the one place a job has, or null when neither does.
 * An import that holds it is the panel's own to follow, so it is not named here.
 */
export function placeHolder(exported: ExportSummary | null, archive: ArchiveJobSummary | null): string | null {
  if (exported && EXPORT_ACTIVE_STATES.includes(exported.state)) {
    const who = exported.startedByYou ? 'you' : exported.startedBy;
    return `The export of “${exported.streamTitle}” (${exported.quality}), started by ${who}, holds the server's one place for a job. An upload can start once it is finished or cancelled.`;
  }
  if (archive && archive.holdsPlace) {
    const who = archive.startedByYou ? 'you' : archive.startedBy;
    return `The archive of “${archive.streamTitle}”, started by ${who}, holds the server's one place for a job. An upload can start once it is finished, paused or cancelled.`;
  }
  return null;
}

/** What the browser knows of a picked file, as the server keeps it. */
export function fileOf(file: File): ImportFile {
  return {
    fileName: file.name,
    sizeBytes: file.size,
    lastModified: Number.isFinite(file.lastModified) ? file.lastModified : null,
  };
}

/** Why a file picked to go on with an import is not the one it started with, or null when it is. */
export function fileMismatch(file: File, started: ImportFile): string | null {
  if (sameImportFile(started, fileOf(file))) return null;
  return `This is not the file the upload started with: that was ${started.fileName}, ${formatBytes(started.sizeBytes)}, last changed at the time the upload started.`;
}

/**
 * An estimate of the chunks the picked qualities take on a stamp, before the file is checked. The file's own quality
 * is the file's size. A lower rung is guessed from the rungs' bitrates against the tallest rung's, as if the file were
 * at the tallest rung's bitrate. The segments are left out: before the check the bytes carry nearly all of it, and
 * the import checks the room again with the real numbers before it writes each quality.
 */
export function chunksEstimate(sizeBytes: number, qualities: readonly string[]): number {
  const top = IMPORT_LADDER[IMPORT_LADDER.length - 1];
  const seconds = (sizeBytes * 8) / (top.kbps * 1000);
  let chunks = 0;
  for (const name of qualities) {
    const rung = IMPORT_LADDER.find((candidate) => candidate.name === name);
    const bytes = rung ? Math.min(sizeBytes, (rung.kbps * 1000 * seconds) / 8) : sizeBytes;
    chunks += importChunksEstimate(bytes, 0);
  }
  return chunks;
}

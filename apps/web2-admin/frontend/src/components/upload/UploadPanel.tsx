import {
  importHoldsPlace,
  STREAM_LIMITS,
  type ArchiveBuyTerms,
  type ArchiveStamp,
  type ImportOptionsResponse,
  type ImportQualityOption,
  type ImportSummary,
} from '@streaming-monorepo/web2-admin-common';
import ArrowOutwardIcon from '@mui/icons-material/ArrowOutward';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import RadioButtonUncheckedIcon from '@mui/icons-material/RadioButtonUnchecked';
import UploadFileIcon from '@mui/icons-material/UploadFile';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  FormGroup,
  FormLabel,
  IconButton,
  LinearProgress,
  Link,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import { type ChangeEvent, type MouseEvent, useCallback, useEffect, useState } from 'react';
import { Link as RouterLink } from 'react-router';

import { fetchArchiveStamps, fetchImportOptions } from '../../api';
import { errorMessage } from '../../errors';
import { shortHex } from '../../format';
import { useArchive } from '../archive/ArchiveProvider';
import { ConfirmDialog } from '../ConfirmDialog';
import { formatBytes, formatUtc, isPlainClick, STREAM_PAGE_LINK_LABEL } from '../export/exportText';
import { useExport } from '../export/ExportProvider';
import { useRunChanges } from '../funding/fundingRunStart';
import { ModalDialog } from '../ModalDialog';
import { useSnackbar } from '../Snackbar';
import { useImport } from './ImportProvider';
import { BuyArchiveStampButton } from './UploadStampBuy';
import {
  chunksEstimate,
  DEFAULT_IMPORT_QUALITIES,
  fileMismatch,
  formatRate,
  formatSpan,
  importNeedsDecision,
  importStatusLine,
  isProcessing,
  NOT_PUBLISHED,
  percentReceived,
  placeHolder,
  processingPercent,
  PUBLISH_WHEN_DONE_HELP,
  PUBLISH_WHEN_DONE_LABEL,
  publishLine,
  qualityLine,
  qualityName,
  receivedLine,
  resumeLabel,
  secondsLeft,
  todayValue,
  UPLOAD_ENTRY_LABEL,
  videoDateToIso,
  waitingFor,
} from './uploadText';

/** What the cancel's confirm says: the buffer goes, and what was posted stays on the stamp. */
export function cancelUploadPrompt(current: ImportSummary): string {
  const posted = current.qualities.reduce((sum, quality) => sum + quality.chunksPosted, 0);
  const left =
    posted > 0
      ? ` The ${posted.toLocaleString('en-US')} chunks already posted stay on the stamp for its life: nothing is taken off a stamp.`
      : '';
  return `What the server received is deleted, and the place is free for another job. The stream stays, without a video, and takes another upload.${left}`;
}

/** What the start's confirm says when an export file is kept on the server: the upload takes its place. */
export const REPLACES_EXPORT_PROMPT =
  'An upload uses the place the exported file is kept in, so starting deletes that file from the server for everyone. Exporting it again reads it from Swarm.';

/** A stamp as the picker names it: its label or batch, and what it still holds. */
function stampLabel(stamp: ArchiveStamp, needed: number | null): string {
  const name = stamp.label ?? shortHex(stamp.batchId);
  if (stamp.roomChunks === null) return `${name} · room not read`;
  const room = `room for ${formatBytes(stamp.roomChunks * 4096)}`;
  return needed !== null && stamp.roomChunks < needed
    ? `${name} · ${room}, too little for this file`
    : `${name} · ${room}`;
}

/** Whether a stamp has room for the chunks the upload is estimated to take; one whose room was not read may. */
function stampFits(stamp: ArchiveStamp, needed: number | null): boolean {
  return needed === null || stamp.roomChunks === null || stamp.roomChunks >= needed;
}

/** A button that opens the browser's file picker, for one video file. */
function FilePicker({
  label,
  name,
  disabled,
  onPick,
}: {
  label: string;
  /** What assistive technology calls the file input. */
  name: string;
  disabled?: boolean;
  onPick: (file: File) => void;
}) {
  const picked = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Cleared, so the same file can be picked again after a refusal.
    event.target.value = '';
    if (file) onPick(file);
  };
  return (
    <Button component="label" variant="outlined" startIcon={<UploadFileIcon />} disabled={disabled}>
      {label}
      <input hidden type="file" accept="video/*" aria-label={name} disabled={disabled} onChange={picked} />
    </Button>
  );
}

/** The archive stamps that can be written, and the terms a new one is bought on, as one read answered them. */
interface WritableStamps {
  stamps: ArchiveStamp[];
  /** Null when the admin offers no purchase, as `ArchiveStampsResponse.buy` is. */
  buy: ArchiveBuyTerms | null;
}

/**
 * The archive stamps that can be written, read when a view needs them, and read again each time a funding run moves
 * on, so a stamp bought in the funding wizard shows. Null while the first read is on its way; a read again keeps what
 * is shown until it answers, and keeps it too when it fails.
 */
function useWritableStamps(needed: boolean): {
  stamps: ArchiveStamp[] | null;
  buy: ArchiveBuyTerms | null;
  error: string | null;
} {
  const [read, setRead] = useState<{ answer: WritableStamps | null; error: string | null }>({
    answer: null,
    error: null,
  });
  const [reads, setReads] = useState(0);
  const readAgain = useCallback(() => setReads((count) => count + 1), []);
  useRunChanges(readAgain);

  useEffect(() => {
    if (needed) setRead({ answer: null, error: null });
  }, [needed]);

  useEffect(() => {
    if (!needed) return;
    let stale = false;
    fetchArchiveStamps().then(
      (answer) => {
        if (stale) return;
        setRead({ answer: { stamps: answer.stamps.filter((stamp) => stamp.writable), buy: answer.buy }, error: null });
      },
      (failure: unknown) => {
        if (stale) return;
        const error = errorMessage(failure, 'The archive stamps could not be read.');
        setRead((was) => (was.answer ? was : { answer: null, error }));
      },
    );
    return () => {
      stale = true;
    };
  }, [needed, reads]);

  return { stamps: read.answer?.stamps ?? null, buy: read.answer?.buy ?? null, error: read.error };
}

/**
 * The stamp picker: a native select, as the stage picker is, so it stays plain on a phone and in the tests. A stamp
 * without the room the upload is estimated to take is shown and cannot be picked.
 */
function StampField({
  stamps,
  error,
  value,
  onChange,
  needed,
  disabled,
}: {
  stamps: ArchiveStamp[] | null;
  error: string | null;
  value: string;
  onChange: (batchId: string) => void;
  /** The chunks the upload is estimated to take, or null before a file is picked. */
  needed: number | null;
  disabled?: boolean;
}) {
  if (error) return <Alert severity="error">{error}</Alert>;
  if (stamps === null) return <CircularProgress size={20} aria-label="reading the archive stamps" />;
  if (stamps.length === 0) {
    return <Alert severity="warning">No archive stamp can be written, and the video is written onto one.</Alert>;
  }
  return (
    <TextField
      select
      label="Archive stamp"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
      slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
      helperText={
        needed === null
          ? 'The video is written to Swarm under this stamp.'
          : `The video is written to Swarm under this stamp. An estimate of the room it takes with what is chosen: about ${formatBytes(needed * 4096)}. The room is checked again before each quality is written.`
      }
    >
      <option value="" disabled>
        Choose a stamp
      </option>
      {stamps.map((stamp) => (
        <option key={stamp.batchId} value={stamp.batchId} disabled={!stampFits(stamp, needed)}>
          {stampLabel(stamp, needed)}
        </option>
      ))}
    </TextField>
  );
}

/**
 * The start view: a title for a new upload stream, or the stream's own, the stamp, the qualities and the file. It is
 * disabled, saying which job holds the place, while an export or an archive does.
 */
function StartView({ streamId }: { streamId: string | null }) {
  const { startNew, startInto } = useImport();
  const { current: exported } = useExport();
  const { current: archive } = useArchive();
  const snackbar = useSnackbar();
  const [options, setOptions] = useState<ImportOptionsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [videoDate, setVideoDate] = useState(() => todayValue());
  const [batchId, setBatchId] = useState('');
  const [chosen, setChosen] = useState<string[]>(DEFAULT_IMPORT_QUALITIES.map((quality) => quality.name));
  const [file, setFile] = useState<File | null>(null);
  const [publishWhenDone, setPublishWhenDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const { stamps, buy, error: stampsError } = useWritableStamps(true);

  useEffect(() => {
    setOptions(null);
    setLoadError(null);
    if (streamId === null) return;
    let stale = false;
    fetchImportOptions(streamId).then(
      (answer) => {
        if (stale) return;
        setOptions(answer);
        setChosen(answer.qualities.map((quality) => quality.name));
      },
      (error: unknown) => {
        if (!stale) setLoadError(errorMessage(error, 'What this stream takes could not be read.'));
      },
    );
    return () => {
      stale = true;
    };
  }, [streamId]);

  const qualities: readonly ImportQualityOption[] = options?.qualities ?? DEFAULT_IMPORT_QUALITIES;
  // In the order offered, the file's own quality first.
  const ordered = qualities.map((quality) => quality.name).filter((name) => chosen.includes(name));
  const needed = file ? chunksEstimate(file.size, ordered) : null;

  // The first stamp with the room, once the stamps are read and whenever the one picked lacks it.
  useEffect(() => {
    if (!stamps || stamps.length === 0) return;
    const picked = stamps.find((stamp) => stamp.batchId === batchId);
    if (picked && stampFits(picked, needed)) return;
    setBatchId(stamps.find((stamp) => stampFits(stamp, needed))?.batchId ?? '');
  }, [stamps, batchId, needed]);

  const held = placeHolder(exported, archive);
  const replacesExport = options ? options.replacesExport : exported?.state === 'done';
  const maxBytes = options?.maxBytes ?? null;
  const tooLarge = file !== null && maxBytes !== null && file.size > maxBytes;
  const required = qualities.filter((quality) => quality.required).map((quality) => quality.name);
  const ready =
    !busy &&
    held === null &&
    file !== null &&
    !tooLarge &&
    batchId !== '' &&
    required.every((name) => chosen.includes(name)) &&
    (streamId === null
      ? title.trim() !== '' && description.trim() !== '' && videoDateToIso(videoDate) !== null
      : options !== null && options.refusal === null);

  const toggle = (name: string) =>
    setChosen((was) => (was.includes(name) ? was.filter((other) => other !== name) : [...was, name]));

  const start = async () => {
    if (!file) return;
    setConfirmReplace(false);
    setBusy(true);
    const choice = { file, batchId, qualities: ordered, publishWhenDone };
    try {
      if (streamId === null) {
        const scheduledStartTime = videoDateToIso(videoDate)!;
        await startNew({ title: title.trim(), description: description.trim(), scheduledStartTime }, choice);
      } else await startInto(streamId, choice);
    } catch (error) {
      snackbar.error(errorMessage(error, 'The upload could not start.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <DialogTitle id="upload-panel-title">
        {streamId === null ? UPLOAD_ENTRY_LABEL : `Upload into “${options?.title ?? 'the stream'}”`}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {streamId === null
              ? 'The video becomes a new stream, a draft with this title, published once it holds the video. '
              : 'The video becomes this stream’s recording. '}
            The browser sends the file to the admin’s server in parts, and the server writes it to Swarm in the
            qualities chosen. If the tab closes, the upload goes on from what the server received once the same file is
            picked again. One job runs at a time: an upload, an export or an archive.
          </Typography>
          {held ? <Alert severity="info">{held}</Alert> : null}
          {loadError ? <Alert severity="error">{loadError}</Alert> : null}
          {options?.refusal ? <Alert severity="warning">{options.refusal.message}</Alert> : null}
          {streamId === null ? (
            // What any stream is made of: the API refuses a stream without a title or a description, as the stream
            // form does. The video's date is the catalogue's, and the one its playlists are dated from.
            <>
              <TextField
                label="Title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                disabled={held !== null}
                required
                fullWidth
                slotProps={{ htmlInput: { maxLength: STREAM_LIMITS.TITLE_MAX } }}
              />
              <TextField
                label="Description"
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                disabled={held !== null}
                required
                fullWidth
                multiline
                minRows={2}
                slotProps={{ htmlInput: { maxLength: STREAM_LIMITS.DESCRIPTION_MAX } }}
              />
              <TextField
                label="Video date"
                type="date"
                value={videoDate}
                onChange={(event) => setVideoDate(event.target.value)}
                disabled={held !== null}
                required
                error={videoDateToIso(videoDate) === null}
                helperText="The date the catalogue shows for the video, today unless it was made earlier."
                slotProps={{ inputLabel: { shrink: true } }}
              />
            </>
          ) : null}
          <Stack direction="row" spacing={2} sx={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <FilePicker label="Choose a video" name="video file" disabled={held !== null} onPick={setFile} />
            {file ? (
              <Typography variant="body2">
                {file.name}, {formatBytes(file.size)}
              </Typography>
            ) : null}
          </Stack>
          {tooLarge ? (
            <Alert severity="error">
              The server takes a file of at most {formatBytes(maxBytes)} now, and this one is {formatBytes(file?.size)}.
            </Alert>
          ) : null}
          <Box component="fieldset" sx={{ border: 0, m: 0, p: 0 }}>
            <FormLabel component="legend">Qualities</FormLabel>
            <FormGroup row>
              {qualities.map((quality) => (
                <FormControlLabel
                  key={quality.name}
                  label={quality.label}
                  control={
                    <Checkbox
                      checked={chosen.includes(quality.name)}
                      // The file's own quality is always written: the others come from it.
                      disabled={held !== null || quality.required}
                      onChange={() => toggle(quality.name)}
                    />
                  }
                />
              ))}
            </FormGroup>
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>
              Which lower qualities are made depends on the file’s picture size: one above the file’s own is left out
              once the file is checked, as no quality is scaled up.
            </Typography>
          </Box>
          <StampField
            stamps={stamps}
            error={stampsError}
            value={batchId}
            onChange={setBatchId}
            needed={needed}
            disabled={held !== null}
          />
          <BuyArchiveStampButton terms={buy} chunkCount={needed} disabled={held !== null} />
          <Box>
            <FormControlLabel
              label={PUBLISH_WHEN_DONE_LABEL}
              control={
                <Checkbox
                  checked={publishWhenDone}
                  disabled={held !== null}
                  onChange={(event) => setPublishWhenDone(event.target.checked)}
                  slotProps={{ input: { 'aria-describedby': 'upload-publish-when-done-help' } }}
                />
              }
            />
            <Typography
              id="upload-publish-when-done-help"
              variant="caption"
              component="p"
              sx={{ color: 'text.secondary' }}
            >
              {PUBLISH_WHEN_DONE_HELP}
            </Typography>
          </Box>
          {replacesExport && held === null ? (
            <Alert severity="info">Starting deletes the exported file kept on the server.</Alert>
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button
          variant="contained"
          disabled={!ready}
          onClick={() => (replacesExport ? setConfirmReplace(true) : void start())}
        >
          {busy ? 'Starting…' : 'Start upload'}
        </Button>
      </DialogActions>
      <ConfirmDialog
        open={confirmReplace}
        title="Delete the exported file?"
        message={REPLACES_EXPORT_PROMPT}
        confirmText="Start upload"
        busy={busy}
        onConfirm={() => void start()}
        onCancel={() => setConfirmReplace(false)}
      />
    </>
  );
}

/** The check and each quality, done, under way or still to come. */
function ProcessingSteps({ current }: { current: ImportSummary }) {
  const checked = current.check !== null || (current.state !== 'checking' && current.state !== 'receiving');
  const checking = current.state === 'checking';
  const duration = current.check?.durationSeconds ?? null;
  const rows = [
    {
      key: 'check',
      name: 'Checking the file',
      line: current.check
        ? `${current.check.width}×${current.check.height}, ${formatSpan(current.check.durationSeconds) ?? 'length unknown'}`
        : null,
      done: checked && !checking,
      now: checking,
    },
    ...current.qualities.map((quality) => ({
      key: quality.name,
      name: qualityName(quality),
      line: qualityLine(quality, duration),
      done: quality.state === 'done',
      now: quality.state !== 'waiting' && quality.state !== 'done',
    })),
  ];
  return (
    <Stack component="ol" spacing={0.5} aria-label="processing steps" sx={{ listStyle: 'none', m: 0, p: 0 }}>
      {rows.map((row) => (
        <Box
          component="li"
          key={row.key}
          aria-current={row.now ? 'step' : undefined}
          sx={{ display: 'flex', alignItems: 'center', gap: 1 }}
        >
          {row.done ? (
            <CheckCircleIcon fontSize="small" color="success" />
          ) : row.now && current.state !== 'paused' ? (
            <CircularProgress size={16} aria-hidden />
          ) : (
            <RadioButtonUncheckedIcon fontSize="small" sx={{ color: 'text.disabled' }} />
          )}
          <Typography variant="body2" sx={{ fontWeight: row.now ? 500 : 400 }}>
            {row.name}
            {row.line ? (
              <Box component="span" sx={{ color: 'text.secondary', fontWeight: 400 }}>
                {` · ${row.line}`}
              </Box>
            ) : null}
          </Typography>
        </Box>
      ))}
    </Stack>
  );
}

/** The follow view: the import on the server, whichever stream it is, with the actions it allows now. */
function FollowView({ openedForStart, onClose }: { openedForStart: boolean; onClose: () => void }) {
  const { current, sending, sendError, holdsFile, pause, resume, replaceFile, changeStamp, cancel, dismiss } =
    useImport();
  const snackbar = useSnackbar();
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [pickError, setPickError] = useState<string | null>(null);
  const [stamp, setStamp] = useState('');
  const wantsStamp = current?.state === 'paused' && current.actions.includes('use_stamp');
  const { stamps, buy, error: stampsError } = useWritableStamps(wantsStamp);

  useEffect(() => setPickError(null), [current?.id]);

  const run = async (work: () => Promise<void>, failure: string) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      snackbar.error(errorMessage(error, failure));
    } finally {
      setBusy(false);
    }
  };

  if (!current) {
    return (
      <>
        <DialogTitle id="upload-panel-title">Upload</DialogTitle>
        <DialogContent>
          <Typography>No upload is on the server.</Typography>
        </DialogContent>
      </>
    );
  }

  const { file } = current;
  const mine = sending !== null && sending.importId === current.id ? sending : null;
  const received = mine ? Math.max(mine.bytesReceived, current.bytesReceived) : current.bytesReceived;
  const rate = mine ? mine.bytesPerSecond : current.receivingBytesPerSecond;
  const left = formatSpan(secondsLeft(file.sizeBytes, received, rate));
  const receiving = current.state === 'receiving';
  const waiting = mine ? null : waitingFor(current, Date.now());
  // Only a tab that holds the file can send the rest of it: any other is asked for the same file to go on.
  const missingFile = current.bytesReceived < file.sizeBytes && !holdsFile;
  const needsFile =
    (receiving && !mine && !holdsFile) ||
    (current.state === 'paused' && missingFile && current.actions.includes('resume'));
  // Replace file: after a file the admin cannot take, and while no tab sends the file.
  const offersReplace =
    current.actions.includes('replace_file') && (current.state === 'paused' || (receiving && !mine));
  const goOn = (picked: File) => {
    const mismatch = fileMismatch(picked, file);
    setPickError(mismatch);
    if (mismatch === null) void run(() => resume(picked), 'The upload could not go on.');
  };
  const processing = processingPercent(current);
  const publish = publishLine(current);

  return (
    <>
      <DialogTitle id="upload-panel-title-row" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        <span id="upload-panel-title">{`“${current.streamTitle}”`}</span>
        <Tooltip title={STREAM_PAGE_LINK_LABEL}>
          <IconButton
            component={RouterLink}
            to={`/streams/${current.streamId}`}
            size="small"
            aria-label={STREAM_PAGE_LINK_LABEL}
            onClick={(event: MouseEvent) => {
              if (isPlainClick(event)) onClose();
            }}
          >
            <ArrowOutwardIcon fontSize="small" />
          </IconButton>
        </Tooltip>
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {file.fileName}, {formatBytes(file.sizeBytes)} · onto {current.batchLabel ?? shortHex(current.batchId)} ·
            started by {current.startedByYou ? 'you' : current.startedBy} at {formatUtc(current.startedAt)}
          </Typography>
          {openedForStart && importHoldsPlace(current.state) ? (
            <Alert severity="info">
              One job runs at a time. This upload has to finish, or be cancelled, before another can start.
            </Alert>
          ) : null}
          {current.state === 'paused' ? (
            <Alert severity={importNeedsDecision(current) ? 'warning' : 'info'}>{importStatusLine(current)}</Alert>
          ) : (
            <Typography>
              {receiving ? `Uploading: ${receivedLine(file.sizeBytes, received)}.` : importStatusLine(current)}
            </Typography>
          )}
          {receiving || (current.state === 'paused' && current.pausedIn === 'receiving') ? (
            <>
              <LinearProgress
                aria-label="upload progress"
                variant="determinate"
                value={percentReceived(file.sizeBytes, received)}
              />
              <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                {receivedLine(file.sizeBytes, received)}
                {receiving && formatRate(rate) ? ` · ${formatRate(rate)}` : ''}
                {receiving && left ? ` · about ${left} left` : ''}
                {waiting ? ` · no part for ${waiting}` : ''}
              </Typography>
            </>
          ) : null}
          {current.state !== 'receiving' && current.pausedIn !== 'receiving' ? (
            <>
              <ProcessingSteps current={current} />
              {isProcessing(current.state) ? (
                <LinearProgress
                  aria-label="processing progress"
                  variant={processing === null ? 'indeterminate' : 'determinate'}
                  value={processing ?? 0}
                />
              ) : null}
              {current.check?.transcodeReason ? (
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                  The file’s own quality is re-encoded: {current.check.transcodeReason}
                </Typography>
              ) : null}
            </>
          ) : null}
          {publish === NOT_PUBLISHED ? (
            <Alert severity="warning">
              Not published: publish it on{' '}
              <Link
                component={RouterLink}
                to={`/streams/${current.streamId}`}
                onClick={(event: MouseEvent) => {
                  if (isPlainClick(event)) onClose();
                }}
              >
                its page
              </Link>
              .
            </Alert>
          ) : publish ? (
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              {publish}
            </Typography>
          ) : null}
          {sendError && !mine ? <Alert severity="error">{sendError}</Alert> : null}
          {needsFile ? (
            <Alert severity="info">
              {receiving && !current.startedByYou
                ? `${current.startedBy}’s browser sends the file. `
                : 'This tab does not hold the file. '}
              To go on from {formatBytes(current.bytesReceived)} here, pick {file.fileName} again.
              <Box sx={{ mt: 1 }}>
                <FilePicker label="Pick the file again" name="the same video file" disabled={busy} onPick={goOn} />
              </Box>
            </Alert>
          ) : null}
          {pickError ? <Alert severity="error">{pickError}</Alert> : null}
          {offersReplace ? (
            <Box>
              <FilePicker
                label="Replace file"
                name="another video file"
                disabled={busy}
                onPick={(picked) =>
                  void run(() => replaceFile(picked), `${picked.name} could not be sent in its place.`)
                }
              />
            </Box>
          ) : null}
          {wantsStamp ? (
            <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start' }}>
              <Box sx={{ flexGrow: 1 }}>
                <StampField
                  stamps={stamps?.filter((candidate) => candidate.batchId !== current.batchId) ?? null}
                  error={stampsError}
                  value={stamp}
                  onChange={setStamp}
                  needed={null}
                  disabled={busy}
                />
              </Box>
              <Button
                disabled={busy || stamp === ''}
                onClick={() => void run(() => changeStamp(stamp), 'That stamp could not be used.')}
              >
                Use this stamp
              </Button>
            </Stack>
          ) : null}
          {wantsStamp ? (
            // Another stamp takes the whole recording, every quality from its first segment.
            <BuyArchiveStampButton
              terms={buy}
              chunkCount={chunksEstimate(
                current.file.sizeBytes,
                current.qualities.map((quality) => quality.name),
              )}
              disabled={busy}
            />
          ) : null}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ flexWrap: 'wrap', gap: 1 }}>
        {current.actions.includes('pause') ? (
          <Button disabled={busy} onClick={() => void run(pause, 'The upload could not pause.')}>
            Pause
          </Button>
        ) : null}
        {current.actions.includes('resume') && !missingFile ? (
          <Button disabled={busy} onClick={() => void run(() => resume(), 'The upload could not go on.')}>
            {resumeLabel(current)}
          </Button>
        ) : null}
        {sendError && holdsFile && receiving && !mine ? (
          <Button disabled={busy} onClick={() => void run(() => resume(), 'The upload could not go on.')}>
            Try again
          </Button>
        ) : null}
        {current.actions.includes('cancel') ? (
          <Button color="error" disabled={busy} onClick={() => setConfirmCancel(true)}>
            Cancel upload
          </Button>
        ) : null}
        {current.actions.includes('dismiss') ? (
          <Button disabled={busy} onClick={() => void run(dismiss, 'It could not be closed.')}>
            Clear from the header
          </Button>
        ) : null}
      </DialogActions>
      <ConfirmDialog
        open={confirmCancel}
        title="Cancel the upload?"
        message={cancelUploadPrompt(current)}
        confirmText="Cancel upload"
        busy={busy}
        onConfirm={() =>
          void run(async () => {
            await cancel();
            setConfirmCancel(false);
          }, 'The upload could not be cancelled.')
        }
        onCancel={() => setConfirmCancel(false)}
      />
    </>
  );
}

/**
 * The upload panel, one for the whole console. Opened from the Streams page or an upload stream's page, it starts an
 * upload; while an upload holds the place, or opened from the widget, it follows the one on the server.
 */
export function UploadPanel() {
  const { current, panel, closePanel } = useImport();
  const starting = panel.view === 'start' && !(current !== null && importHoldsPlace(current.state));
  return (
    <ModalDialog open={panel.open} onClose={closePanel} maxWidth="sm" fullWidth aria-labelledby="upload-panel-title">
      {starting ? (
        <StartView key={panel.streamId ?? 'new'} streamId={panel.streamId} />
      ) : (
        <FollowView openedForStart={panel.view === 'start'} onClose={closePanel} />
      )}
    </ModalDialog>
  );
}

import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import {
  Alert,
  Box,
  Button,
  CircularProgress,
  IconButton,
  Paper,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material';
import AddIcon from '@mui/icons-material/Add';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined';
import ImageNotSupportedOutlinedIcon from '@mui/icons-material/ImageNotSupportedOutlined';
import RefreshIcon from '@mui/icons-material/Refresh';
import UploadIcon from '@mui/icons-material/Upload';
import type { CatalogueWriteStatus, StageSummary, Stream } from '@streaming-monorepo/web2-admin-common';

import * as api from '../api';
import { errorMessage } from '../errors';
import { formatDateTime } from '../dateUtil';
import { ArchiveBadge } from '../components/archive/ArchiveBadge';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { MediaTypeChip, StatusChip } from '../components/StatusChip';
import { useSnackbar } from '../components/Snackbar';
import { RecordingCheckPanel, RecordingMark } from '../components/recordings/RecordingCheckPanel';
import { CatalogueWriteBanner } from '../components/stages/CatalogueWriteBanner';
import { unknownStageLabel } from '../components/stages/StageField';
import { useImport } from '../components/upload/ImportProvider';
import { UPLOAD_ENTRY_LABEL } from '../components/upload/uploadText';
import { isLiveTest, TestLiveMark, TestMark, useLiveClock } from '../components/testStreams/TestStreamMarks';

/** The filter's two values that are not a stage id. */
const ALL_STAGES = 'all';
const NO_STAGE = 'none';

/** The Show filter: every stream, the test streams alone, or the rest. */
type KindFilter = 'all' | 'test' | 'event';

const KIND_OPTIONS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: 'All streams' },
  { value: 'test', label: 'Test streams' },
  { value: 'event', label: 'Event streams' },
];

function ofKind(stream: Stream, kind: KindFilter): boolean {
  return kind === 'all' || (kind === 'test') === stream.test;
}

/** A stage's name, and that it was retired when it was. */
function stageLabel(stage: StageSummary): string {
  return stage.retiredAt ? `${stage.name} (retired)` : stage.name;
}

function StageName({ stageId, stages }: { stageId: string | null; stages: ReadonlyMap<string, StageSummary> }) {
  if (!stageId) {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        No stage
      </Typography>
    );
  }
  const stage = stages.get(stageId);
  return (
    <Typography variant="body2" sx={stage?.retiredAt ? { color: 'text.secondary' } : undefined}>
      {stage ? stageLabel(stage) : unknownStageLabel(stageId)}
    </Typography>
  );
}

function Thumbnail({ stream }: { stream: Stream }) {
  if (!stream.hasThumbnail) {
    return (
      <Box
        sx={{
          width: 96,
          height: 54,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          borderRadius: 1,
          bgcolor: 'action.hover',
          color: 'text.disabled',
        }}
      >
        <ImageNotSupportedOutlinedIcon fontSize="small" />
      </Box>
    );
  }
  return (
    <Box
      component="img"
      src={api.thumbnailUrl(stream)}
      alt={`${stream.title} thumbnail`}
      sx={{ width: 96, height: 54, objectFit: 'cover', borderRadius: 1 }}
    />
  );
}

export function StreamsPage() {
  const navigate = useNavigate();
  const snackbar = useSnackbar();
  const [streams, setStreams] = useState<Stream[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toDelete, setToDelete] = useState<Stream | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [stages, setStages] = useState<ReadonlyMap<string, StageSummary>>(new Map());
  const [stageFilter, setStageFilter] = useState(ALL_STAGES);
  const [kindFilter, setKindFilter] = useState<KindFilter>('all');
  const [catalogueWrite, setCatalogueWrite] = useState<CatalogueWriteStatus | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // The time each live test has run, worked out again while one is live.
  const liveClock = useLiveClock(streams?.some(isLiveTest) ?? false);
  const { current: upload, openPanel: openUpload, streamsCreated } = useImport();

  const load = useCallback(() => {
    setError(null);
    api
      .fetchStreams()
      .then(setStreams)
      .catch((e: unknown) => setError(errorMessage(e, 'Failed to load streams')));
    // Only for the names in the Stage column and the filter. The list stands
    // without them, and names each stage by its id instead.
    api
      .fetchStages()
      .then((list) => setStages(new Map(list.map((stage) => [stage.stageId, stage]))))
      .catch(() => undefined);
    // Apart from the list: a banner that cannot be read is no reason not to show the streams, and a publish that is
    // refused still says why in its own answer.
    api
      .fetchCatalogueWrite()
      .then((status) => {
        setCatalogueWrite(status);
        setNow(Date.now());
      })
      .catch(() => setCatalogueWrite(null));
  }, []);

  // Every stage the manager pushed, retired ones included, and any stage a
  // stream names that the list does not hold, so no stream is out of reach.
  const filterOptions = [...stages.values()].map((stage) => ({ value: stage.stageId, label: stageLabel(stage) }));
  for (const stream of streams ?? []) {
    const { stageId } = stream;
    if (stageId && !stages.has(stageId) && !filterOptions.some((option) => option.value === stageId)) {
      filterOptions.push({ value: stageId, label: unknownStageLabel(stageId) });
    }
  }
  const shown =
    streams?.filter(
      (stream) =>
        ofKind(stream, kindFilter) &&
        (stageFilter === ALL_STAGES
          ? true
          : stageFilter === NO_STAGE
            ? !stream.stageId
            : stream.stageId === stageFilter),
    ) ?? null;

  useEffect(load, [load]);

  // "Upload a video" makes a stream, even when its upload is then refused, and an upload that finishes gives its
  // stream a recording: the list shows both.
  const uploadMark = upload ? `${upload.id}@${upload.state === 'done' ? 'done' : 'on'}` : null;
  useEffect(() => {
    if (uploadMark !== null || streamsCreated > 0) load();
  }, [uploadMark, streamsCreated, load]);

  const confirmDelete = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.deleteStream(toDelete.id);
      setStreams((prev) => prev?.filter((s) => s.id !== toDelete.id) ?? null);
      snackbar.success(`"${toDelete.title}" deleted.`);
      setToDelete(null);
    } catch (e) {
      snackbar.error(errorMessage(e, 'Failed to delete the stream'));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <Stack spacing={3}>
      <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
        <Typography variant="h5" component="h1" sx={{ flexGrow: 1 }}>
          Streams
        </Typography>
        {/* `publishing` is transient and nothing pushes the transition here. */}
        <Tooltip title="Refresh">
          <IconButton aria-label="refresh streams" onClick={load}>
            <RefreshIcon />
          </IconButton>
        </Tooltip>
        {/* A video file becomes a new upload stream, a draft whose recording the file is. */}
        <Button variant="outlined" startIcon={<UploadIcon />} onClick={() => openUpload(null)}>
          {UPLOAD_ENTRY_LABEL}
        </Button>
        {/* Create New Stream makes a test stream too, with its Test stream box. */}
        <Button variant="contained" startIcon={<AddIcon />} onClick={() => navigate('/create')}>
          Create New Stream
        </Button>
      </Stack>

      <CatalogueWriteBanner status={catalogueWrite} now={now} />

      <RecordingCheckPanel onChanged={load} />

      {error ? (
        <Alert
          severity="error"
          action={
            <Button color="inherit" size="small" onClick={load}>
              Retry
            </Button>
          }
        >
          {error}
        </Alert>
      ) : null}

      {!streams && !error ? (
        <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
          <CircularProgress aria-label="Loading streams" />
        </Box>
      ) : null}

      {streams && streams.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 6, textAlign: 'center' }}>
          <Typography variant="body1" gutterBottom>
            No streams yet.
          </Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            Create the first one to get its OBS connection details, then publish it to the stream list.
          </Typography>
        </Paper>
      ) : null}

      {streams && streams.length > 0 ? (
        <Stack direction="row" spacing={2} useFlexGap sx={{ flexWrap: 'wrap' }}>
          <TextField
            id="streams-stage-filter"
            label="Stage"
            select
            size="small"
            value={stageFilter}
            onChange={(e) => setStageFilter(e.target.value)}
            sx={{ minWidth: 220, maxWidth: '100%' }}
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          >
            <option value={ALL_STAGES}>All stages</option>
            {filterOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
            <option value={NO_STAGE}>No stage</option>
          </TextField>
          <TextField
            id="streams-kind-filter"
            label="Show"
            select
            size="small"
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as KindFilter)}
            sx={{ minWidth: 220, maxWidth: '100%' }}
            slotProps={{ select: { native: true }, inputLabel: { shrink: true } }}
          >
            {KIND_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </TextField>
        </Stack>
      ) : null}

      {shown && streams && streams.length > 0 && shown.length === 0 ? (
        <Paper variant="outlined" sx={{ p: 4, textAlign: 'center' }}>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>
            {kindFilter !== 'all'
              ? 'No streams of this kind here.'
              : stageFilter === NO_STAGE
                ? 'No streams without a stage.'
                : 'No streams on this stage.'}
          </Typography>
        </Paper>
      ) : null}

      {shown && shown.length > 0 ? (
        <TableContainer component={Paper} variant="outlined">
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell />
                <TableCell>Title</TableCell>
                <TableCell>Stage</TableCell>
                <TableCell>Media type</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Scheduled start</TableCell>
                <TableCell align="right">Actions</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {shown.map((stream) => (
                <TableRow key={stream.id} hover>
                  <TableCell sx={{ width: 112 }}>
                    <Thumbnail stream={stream} />
                  </TableCell>
                  {/*
                    A title up to 100 characters with no space in it used to
                    widen this column past the screen. It wraps inside a
                    bounded width instead, so a long title makes the row taller.
                  */}
                  <TableCell sx={{ minWidth: 180, maxWidth: 360 }}>
                    <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
                      {stream.title}
                    </Typography>
                    {/*
                      Two lines at most: a description may run to 500
                      characters, and printed whole it made the row about
                      twenty lines tall. The whole of it is on hover, and on
                      the details page.
                    */}
                    <Typography
                      variant="caption"
                      title={stream.description}
                      sx={{
                        color: 'text.secondary',
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {stream.description}
                    </Typography>
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <StageName stageId={stream.stageId} stages={stages} />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <MediaTypeChip mediaType={stream.mediaType} />
                  </TableCell>
                  <TableCell sx={{ whiteSpace: 'nowrap' }}>
                    <Stack spacing={0.5} sx={{ alignItems: 'flex-start' }}>
                      {stream.test ? <TestMark /> : null}
                      <StatusChip status={stream.status} publishError={stream.publishError} />
                      <TestLiveMark stream={stream} now={liveClock} />
                      <ArchiveBadge archive={stream.archive} />
                      <RecordingMark stream={stream} />
                    </Stack>
                  </TableCell>
                  <TableCell>{formatDateTime(stream.scheduledStartTime)}</TableCell>
                  <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>
                    <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
                      {/* A test stream stays as it was created: the API refuses an edit of one. */}
                      {stream.test ? null : (
                        <Button size="small" startIcon={<EditIcon />} onClick={() => navigate(`/edit/${stream.id}`)}>
                          Edit
                        </Button>
                      )}
                      <Button
                        size="small"
                        startIcon={<InfoOutlinedIcon />}
                        onClick={() => navigate(`/streams/${stream.id}`)}
                      >
                        Details
                      </Button>
                      <Button size="small" color="error" startIcon={<DeleteIcon />} onClick={() => setToDelete(stream)}>
                        Delete
                      </Button>
                    </Stack>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      ) : null}

      <ConfirmDialog
        open={toDelete !== null}
        title="Delete Stream"
        message={`Are you sure you want to delete "${toDelete?.title ?? ''}"?`}
        confirmText={deleting ? 'Deleting…' : 'Delete'}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onCancel={() => setToDelete(null)}
      />
    </Stack>
  );
}

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  CircularProgress,
  Divider,
  FormControlLabel,
  FormHelperText,
  Grid,
  Paper,
  Stack,
  Typography,
} from '@mui/material';
import {
  type MediaType,
  type StageSummary,
  type Stream,
  type StreamInput,
  type StreamLink,
} from '@streaming-monorepo/web2-admin-common';

import * as api from '../api';
import { errorMessage, SCHEDULE_LOCKED, STAGE_LOCKED } from '../errors';
import { thumbnailRefusal } from '../thumbnailCheck';
import { dateTimeLocalValueToIso, isoToDateTimeLocalValue } from '../dateUtil';
import {
  DescriptionField,
  isBlankLink,
  isCompleteLink,
  LinksField,
  NameField,
  TagsField,
  ThumbnailField,
} from '../components/StreamFormFields';
import { ScheduleField } from '../components/schedule/ScheduleField';
import { assignableStages, StageField, StageReadinessWarning } from '../components/stages/StageField';
import { nextFullHourValue } from '../components/schedule/scheduleTime';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { useSnackbar } from '../components/Snackbar';

/** msrs-client's messages, so the two consoles fail the same way. */
export const ERROR_MESSAGES = {
  NAME_REQUIRED: 'Stream name is required',
  DESCRIPTION_REQUIRED: 'Description is required',
  SCHEDULED_TIME_REQUIRED: 'Scheduled start time is required',
  LINK_INCOMPLETE: 'Each link needs a label and an address that starts with https://',
};

/**
 * The required fields in the order the form asks for them. One table, so the
 * check that blocks a submit and the check that decides a message has been
 * answered can never disagree about what "filled in" means.
 */
const REQUIRED: { message: string; filled: (form: FormState) => boolean }[] = [
  {
    message: ERROR_MESSAGES.NAME_REQUIRED,
    filled: (form) => Boolean(form.title.trim()),
  },
  {
    message: ERROR_MESSAGES.DESCRIPTION_REQUIRED,
    filled: (form) => Boolean(form.description.trim()),
  },
  {
    message: ERROR_MESSAGES.SCHEDULED_TIME_REQUIRED,
    filled: (form) => Boolean(form.scheduledStartTime),
  },
  {
    // A row left blank is not a link and is dropped on save, so only a row somebody started can fail.
    message: ERROR_MESSAGES.LINK_INCOMPLETE,
    filled: (form) => form.links.every((link) => isBlankLink(link) || isCompleteLink(link)),
  },
];

function firstMissing(form: FormState): string | null {
  return REQUIRED.find((rule) => !rule.filled(form))?.message ?? null;
}

interface FormState {
  title: string;
  description: string;
  tags: string[];
  /** The rows as typed. Blank rows are left out when the form is saved. */
  links: StreamLink[];
  mediaType: MediaType;
  /** A `datetime-local` value, i.e. local wall-clock time, or ''. */
  scheduledStartTime: string;
  /** The stage's id, or '' for none. */
  stageId: string;
}

const EMPTY: FormState = {
  title: '',
  description: '',
  tags: [],
  links: [],
  mediaType: 'video',
  scheduledStartTime: '',
  stageId: '',
};

/**
 * A new stream starts at the next full hour rather than empty: the operator
 * either accepts it or moves it, and neither costs a trip to the calendar.
 */
function freshForm(): FormState {
  return { ...EMPTY, scheduledStartTime: nextFullHourValue(new Date()) };
}

/**
 * Audio Only is no longer offered, so the form saves a stream as video. A stream the API has locked the
 * media type of, once it is published or has gone live, keeps the one it has, because the API refuses to change it.
 */
function mediaTypeToSave(stream: Stream): MediaType {
  const locked = stream.status === 'published' || stream.status === 'live' || stream.status === 'vod';
  return locked ? stream.mediaType : 'video';
}

/**
 * The form state as the contract wants it, or null when the schedule is not a
 * time this can send. The API requires a scheduled start now, so a value the
 * conversion cannot read is the same failure as an empty field rather than a
 * null quietly put on the wire.
 */
function toInput(form: FormState, { upload = false }: { upload?: boolean } = {}): StreamInput | null {
  const scheduledStartTime = dateTimeLocalValueToIso(form.scheduledStartTime);
  if (!scheduledStartTime) return null;
  return {
    title: form.title.trim(),
    description: form.description.trim(),
    tags: form.tags,
    links: form.links
      .filter((link) => !isBlankLink(link))
      .map((link) => ({ label: link.label.trim(), href: link.href.trim() })),
    mediaType: form.mediaType,
    scheduledStartTime,
    // An upload stream takes no stage: its save leaves the field out, which leaves the stream as it is.
    ...(upload ? {} : { stageId: form.stageId || null }),
  };
}

/**
 * Said beside the stage of a draft from before stages that holds a recording,
 * and again before its first stage is saved.
 */
export const FIRST_STAGE_IS_FINAL =
  'This stream holds a recording made before stages. The first stage you give it is final, and only a stage that signs as the recording’s owner is offered.';

/**
 * Why the stream's stage can no longer change, as the API would say it, or
 * null while it can. Publishing fixes it, and a stream that holds a recording
 * keeps the stage the recording was made on; one from before stages, which
 * holds a recording and no stage, may still be given its first.
 */
function stageLockOf(stream: Stream | null): string | null {
  if (!stream) return null;
  if (stream.status !== 'draft') return STAGE_LOCKED.published;
  if (stream.manifestIndex != null && stream.stageId !== null) return STAGE_LOCKED.recording;
  return null;
}

/** Said when a test stream is sent with no stage: a test checks the path to one stage. */
export const TEST_STAGE_REQUIRED = 'Pick the stage the test runs on.';

/** Under the Test stream box on Create New Stream. */
export const TEST_STREAM_HELP = 'Test stream will not be visible to viewers.';

/**
 * The media type of every test stream. The stream form offers no media type and saves every stream as video, so a
 * test stream is video too, and an address that names a media type is not read.
 */
const TEST_STREAM_MEDIA_TYPE: MediaType = 'video';

/** The messages the Test stream box makes moot when it changes: each about a field required on one side alone. */
const REQUIRED_MESSAGES: readonly string[] = [...REQUIRED.map((rule) => rule.message), TEST_STAGE_REQUIRED];

/**
 * `/create` and `/edit/:id`. On create, the Test stream box under Stream Name makes the stream a test stream: Name and
 * Stage stay, the fields a test stream does not take are disabled with their values kept, and Create sends
 * `POST /api/streams/test` as a video stream with no image. "Test this setup" on a stream's page opens
 * `/create?test=1&stageId=<id>`, with the box checked and that stage filled in.
 */
export function StreamFormPage() {
  const { id } = useParams<{ id?: string }>();
  const isEdit = Boolean(id);
  const navigate = useNavigate();
  const snackbar = useSnackbar();
  const [params] = useSearchParams();
  const testParam = !id && params.get('test') === '1';
  const stageParam = id ? '' : (params.get('stageId') ?? '');

  const [form, setForm] = useState<FormState>(() => (isEdit ? EMPTY : { ...freshForm(), stageId: stageParam }));
  // The Test stream box, on create alone.
  const [test, setTest] = useState(testParam);
  const testOnly = test && !isEdit;
  const [loaded, setLoaded] = useState<Stream | null>(null);
  const [loading, setLoading] = useState(isEdit);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const [picked, setPicked] = useState<File | null>(null);
  const [removeStored, setRemoveStored] = useState(false);
  // A refused pick is shown beside the picker, at the foot of a long form. In the form's own error
  // line at the top it was off screen, and the operator saw nothing happen.
  const [thumbnailError, setThumbnailError] = useState<string | null>(null);
  // Counts picks and route changes, so a pick whose file read finishes after a newer pick, or after
  // the form moved to another stream, is dropped instead of landing on the wrong one.
  const pickGeneration = useRef(0);

  // Loaded once, so a stage that appears meanwhile shows on the next visit to
  // the form.
  const [stages, setStages] = useState<StageSummary[] | null>(null);
  const [stagesError, setStagesError] = useState<string | null>(null);
  // The save waiting on the operator's word that the first stage is final.
  const [confirmFirstStage, setConfirmFirstStage] = useState<StreamInput | null>(null);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    const next = { ...form, [key]: value };
    setForm(next);
    // A "… is required" message is about the form as it was when Create was
    // pressed. Leaving it up once the operator has typed the missing value
    // paints a filled field red and contradicts what they are looking at, so
    // the message goes the moment the field it names is answered. Anything
    // else on screen — a rejected thumbnail, a failed save — is about
    // something this keystroke did not touch, and stays.
    const rule = REQUIRED.find((r) => r.message === error);
    if (rule?.filled(next)) setError(null);
    if (error === TEST_STAGE_REQUIRED && next.stageId) setError(null);
  };

  // Checking or unchecking changes which fields are required, so a "… is required" message from before is moot.
  // The values of the fields it disables stay as they were.
  const toggleTest = (checked: boolean) => {
    setTest(checked);
    if (error !== null && REQUIRED_MESSAGES.includes(error)) setError(null);
  };

  useEffect(() => {
    // One component serves /create and /edit/:id, so a change of route param
    // has to clear everything the previous stream put here — an unsaved file
    // pick included, or it would be applied to the wrong stream on save.
    pickGeneration.current += 1;
    setPicked(null);
    setRemoveStored(false);
    setThumbnailError(null);
    setError(null);
    if (!id) {
      setLoaded(null);
      setForm({ ...freshForm(), stageId: stageParam });
      setTest(testParam);
      return;
    }
    let cancelled = false;
    setLoading(true);
    api
      .fetchStream(id)
      .then((stream) => {
        if (cancelled) return;
        setLoaded(stream);
        setForm({
          title: stream.title,
          description: stream.description,
          tags: stream.tags,
          links: stream.links,
          mediaType: mediaTypeToSave(stream),
          scheduledStartTime: isoToDateTimeLocalValue(stream.scheduledStartTime),
          stageId: stream.stageId ?? '',
        });
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(errorMessage(e, 'Failed to load the stream'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // A new address on create, "Test this setup" from another stream say, starts the form again from it.
  }, [id, testParam, stageParam]);

  useEffect(() => {
    let cancelled = false;
    api
      .fetchStages()
      .then((list) => {
        if (!cancelled) setStages(list);
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setStages([]);
        setStagesError(errorMessage(e, 'Could not load the stages'));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // A new stream starts on the one stage it could go on, when there is only
  // one. Only on create: an edit shows the stage the stream has, and a save
  // must not move it anywhere the operator did not pick.
  useEffect(() => {
    if (isEdit || !stages) return;
    const offered = assignableStages(stages);
    if (offered.length !== 1) return;
    setForm((current) => (current.stageId === '' ? { ...current, stageId: offered[0]!.stageId } : current));
  }, [isEdit, stages, id]);

  // The object URL is created in an effect, not in a memo, so its revoke is
  // tied to the same lifecycle that created it. jsdom has no object URLs and
  // the preview is decoration, so it is skipped there rather than guarded for.
  const [pickedPreview, setPickedPreview] = useState<string | null>(null);
  useEffect(() => {
    if (!picked || typeof URL.createObjectURL !== 'function') {
      setPickedPreview(null);
      return;
    }
    const url = URL.createObjectURL(picked);
    setPickedPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [picked]);

  // Once an encoder has connected, the schedule stops being editable: it is a
  // promise about a stream that has already started, and viewers have read it
  // off the catalogue entry. Everything else stays editable, live included,
  // because a typo in a title is worth fixing mid-broadcast.
  //
  // A stream that went live without a stored schedule (a row the API created
  // before one was required) has no promise to protect, and the API will not
  // accept a save without a time, so the field stays open until it has one.
  // The backend applies the same exception.
  const hasGoneLive = loaded?.status === 'live' || loaded?.status === 'vod';
  const scheduleLocked = hasGoneLive && loaded?.scheduledStartTime !== null;

  const stageLock = stageLockOf(loaded);
  // A draft from before stages that holds a recording may be given a stage
  // once, and then keeps it: the recording lives under that stage's owner.
  // An upload stream has no stage, and takes none: the form shows no stage picker for it.
  const isUpload = loaded?.upload === true;
  const firstStageIsFinal =
    !isUpload && loaded?.status === 'draft' && loaded.manifestIndex != null && loaded.stageId === null;
  const chosenStage = stages?.find((stage) => stage.stageId === form.stageId) ?? null;

  const storedThumbnail = loaded?.hasThumbnail && !removeStored && !picked ? api.thumbnailUrl(loaded) : null;

  // `accept` is a hint the operator can bypass with "all files", and a file's
  // name says nothing about its content, so the pick is checked here too
  // rather than surfacing as a 415 after the row has already been saved.
  const pickThumbnail = async (file: File) => {
    const generation = ++pickGeneration.current;
    const refusal = await thumbnailRefusal(file);
    if (generation !== pickGeneration.current) return;
    if (refusal) {
      setThumbnailError(refusal);
      return;
    }
    setThumbnailError(null);
    setPicked(file);
    setRemoveStored(false);
  };

  const removeThumbnail = () => {
    setThumbnailError(null);
    setPicked(null);
    if (loaded?.hasThumbnail) setRemoveStored(true);
  };

  // A test stream takes a name and a stage alone, as a video stream with no image. Catches every failure into the
  // form's error line, like `submit`.
  const createTest = async () => {
    if (!form.title.trim()) {
      setError(ERROR_MESSAGES.NAME_REQUIRED);
      return;
    }
    if (!form.stageId) {
      setError(TEST_STAGE_REQUIRED);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      const created = await api.createTestStream({
        title: form.title.trim(),
        mediaType: TEST_STREAM_MEDIA_TYPE,
        stageId: form.stageId,
      });
      snackbar.success(`"${created.title}" created.`);
      navigate(`/streams/${created.id}`);
    } catch (err) {
      setError(errorMessage(err, 'Failed to create the test stream'));
      setSaving(false);
    }
  };

  // Catches every failure into the form's error line, so the form calls it without awaiting.
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (testOnly) {
      await createTest();
      return;
    }
    const invalid = firstMissing(form);
    if (invalid) {
      setError(invalid);
      return;
    }
    const input = toInput(form, { upload: isUpload });
    if (!input) {
      setError(ERROR_MESSAGES.SCHEDULED_TIME_REQUIRED);
      return;
    }
    setError(null);
    // The first stage of a recording from before stages cannot be taken back,
    // so it is asked for once more before it is sent.
    if (firstStageIsFinal && input.stageId) {
      setConfirmFirstStage(input);
      return;
    }
    await save(input);
  };

  // Catches every failure into the form's error line, like `submit`.
  const save = async (input: StreamInput) => {
    setSaving(true);

    let saved: Stream;
    try {
      saved = id ? await api.updateStream(id, input) : await api.createStream(input);
    } catch (err) {
      setError(errorMessage(err, isEdit ? 'Failed to update stream' : 'Failed to create stream'));
      setSaving(false);
      return;
    }

    // The image travels on its own endpoint, after the row exists. A failure
    // here must not read as "the stream was not saved" — it was, and sending
    // the operator back to a form that would create a second one is worse
    // than moving on with the thumbnail called out.
    try {
      if (picked) {
        await api.uploadThumbnail(saved.id, picked);
      } else if (removeStored) {
        await api.deleteThumbnail(saved.id);
      }
      snackbar.success(isEdit ? 'Stream updated.' : `"${saved.title}" created.`);
    } catch (err) {
      snackbar.error(`Stream saved, but the thumbnail did not: ${errorMessage(err, 'the upload failed')}`);
    }

    setSaving(false);
    navigate(`/streams/${saved.id}`);
  };

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 8 }}>
        <CircularProgress aria-label="Loading stream" />
      </Box>
    );
  }

  return (
    // A form is read down one column, and a text field stretched across a
    // 1200px page is harder to fill in, not easier. The heading is capped with
    // the card so the two stay on the same left edge.
    <Stack spacing={3} sx={{ width: '100%', maxWidth: 760, mx: 'auto' }}>
      <Typography variant="h5" component="h1">
        {isEdit ? 'Edit Stream' : 'Create New Stream'}
      </Typography>

      <Paper variant="outlined" sx={{ p: 3 }}>
        <Box component="form" onSubmit={(e) => void submit(e)} noValidate>
          <Stack spacing={3}>
            {error ? <Alert severity="error">{error}</Alert> : null}

            <NameField
              value={form.title}
              onChange={(v) => set('title', v)}
              error={error === ERROR_MESSAGES.NAME_REQUIRED}
              disabled={saving}
            />
            {isEdit ? null : (
              // The box's outline is drawn 3px inside its icon, so the group sits 4px closer to Stream Name than the
              // form's gap (`&&` outweighs the Stack's own margin), and the space over the box matches the space
              // under its helper text.
              <Box sx={{ '&&': { mt: 2.5 } }}>
                <FormControlLabel
                  control={
                    // No padding above and below the box, so the space over it and under its helper text is the
                    // form's gap and not the checkbox's own.
                    <Checkbox
                      checked={test}
                      onChange={(e) => toggleTest(e.target.checked)}
                      disabled={saving}
                      sx={{ py: 0 }}
                    />
                  }
                  label="Test stream"
                />
                <FormHelperText sx={{ mt: 0 }}>{TEST_STREAM_HELP}</FormHelperText>
              </Box>
            )}
            <DescriptionField
              value={form.description}
              onChange={(v) => set('description', v)}
              error={!testOnly && error === ERROR_MESSAGES.DESCRIPTION_REQUIRED}
              disabled={saving || testOnly}
            />
            {/*
              Two short answers that both grow downwards — a list of chips and
              a time with its shortcuts — so they sit side by side on a wide
              screen and stack on a narrow one.
            */}
            <Grid container spacing={3} sx={{ alignItems: 'flex-start' }}>
              <Grid size={{ xs: 12, md: 6 }}>
                <TagsField value={form.tags} onChange={(v) => set('tags', v)} disabled={saving || testOnly} />
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <ScheduleField
                  value={form.scheduledStartTime}
                  onChange={(v) => set('scheduledStartTime', v)}
                  error={!testOnly && error === ERROR_MESSAGES.SCHEDULED_TIME_REQUIRED}
                  disabled={saving || scheduleLocked || testOnly}
                  helperText={scheduleLocked ? SCHEDULE_LOCKED : undefined}
                  // Checking Test stream greys the shortcuts out rather than dropping them, so the form keeps its height.
                  keepShortcutsWhenDisabled={testOnly}
                />
              </Grid>
            </Grid>
            <LinksField
              value={form.links}
              onChange={(v) => set('links', v)}
              error={error === ERROR_MESSAGES.LINK_INCOMPLETE}
              disabled={saving}
            />
            {/*
              Where the encoder sends the stream, and which stage's details the
              OBS panel shows. The API refuses a move once the stream is
              published, and a publish of a draft with none.
            */}
            {isUpload ? null : (
              <Stack spacing={1}>
                <StageField
                  value={form.stageId}
                  onChange={(v) => set('stageId', v)}
                  stages={stages}
                  loadError={stagesError}
                  disabled={saving || stageLock !== null}
                  helperText={stageLock ?? undefined}
                  recordingOwner={firstStageIsFinal ? (loaded?.owner ?? null) : null}
                />
                {firstStageIsFinal ? <Alert severity="warning">{FIRST_STAGE_IS_FINAL}</Alert> : null}
                {/*
                Readiness is worth a word only while the operator can still
                pick another stage. Once publishing or a recording has fixed
                it, nothing on this form can act on it.
              */}
                {chosenStage && stageLock === null ? <StageReadinessWarning stage={chosenStage} /> : null}
              </Stack>
            )}

            <Divider />

            <ThumbnailField
              previewUrl={pickedPreview ?? storedThumbnail}
              fileName={picked?.name ?? null}
              onPick={(file) => void pickThumbnail(file)}
              onRemove={removeThumbnail}
              error={thumbnailError}
              disabled={saving || testOnly}
            />

            <Stack direction="row" spacing={2}>
              <Button type="submit" variant="contained" disabled={saving}>
                {saving
                  ? isEdit
                    ? 'Updating Stream…'
                    : 'Creating Stream…'
                  : isEdit
                    ? 'Update Stream'
                    : 'Create Stream'}
              </Button>
              <Button onClick={() => navigate(-1)} disabled={saving}>
                Cancel
              </Button>
            </Stack>
          </Stack>
        </Box>
      </Paper>

      <ConfirmDialog
        open={confirmFirstStage !== null}
        title="Give the recording its stage"
        message={`${FIRST_STAGE_IS_FINAL} Save with ${chosenStage?.name ?? 'this stage'}?`}
        confirmText="Save"
        onConfirm={() => {
          const input = confirmFirstStage;
          setConfirmFirstStage(null);
          if (input) void save(input);
        }}
        onCancel={() => setConfirmFirstStage(null)}
      />
    </Stack>
  );
}

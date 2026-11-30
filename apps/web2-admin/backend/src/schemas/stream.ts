import { MEDIA_TYPES, STREAM_LIMITS, viewerUrlProblem, type MediaType } from '@streaming-monorepo/web2-admin-common';
import { InferType, array, mixed, object, string } from 'yup';

export const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Tags are trimmed and deduplicated before the element rules run, so the
 * stored value is exactly what was accepted: `.max` counts distinct tags, and
 * a whitespace-only tag fails the per-element `min(1)` instead of being stored
 * as an empty chip.
 */
const tagsField = () =>
  array()
    .of(
      string()
        .required()
        .trim()
        .min(1)
        .max(STREAM_LIMITS.TAG_MAX_LENGTH, `each tag must be at most ${STREAM_LIMITS.TAG_MAX_LENGTH} characters`),
    )
    .transform((value: unknown) =>
      Array.isArray(value) ? [...new Set(value.map((v) => (typeof v === 'string' ? v.trim() : v)))] : value,
    )
    .max(STREAM_LIMITS.TAGS_MAX, `at most ${STREAM_LIMITS.TAGS_MAX} tags`)
    .default([]);

/**
 * An address that names https and spells out both slashes. `new URL()` alone
 * takes `https:host/path`, which a browser on an https page resolves against
 * that page's own site, and the address is stored as it was typed.
 */
const isHttpsAddress = (value: string): boolean => {
  if (!/^https:\/\//i.test(value)) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * The stream's links, each a label and an https address, both trimmed. Only
 * https is taken because a viewer renders the address as a link: `http` would
 * be mixed content on a page served over https, and any other scheme is not a
 * page at all.
 *
 * Absent leaves the stream's links as they are, as an absent stage does, so a
 * client that does not know about links cannot clear them. An empty list
 * clears them.
 */
const linksField = () =>
  array()
    .of(
      object({
        label: string()
          .required('each link needs a label')
          .trim()
          .max(
            STREAM_LIMITS.LINK_LABEL_MAX,
            `each link label must be at most ${STREAM_LIMITS.LINK_LABEL_MAX} characters`,
          ),
        href: string()
          .required('each link needs an address')
          .trim()
          .max(
            STREAM_LIMITS.LINK_HREF_MAX,
            `each link address must be at most ${STREAM_LIMITS.LINK_HREF_MAX} characters`,
          )
          .test(
            'https-address',
            'each link address must start with https://',
            // An empty address is the required rule's to refuse, once.
            (value) => !value || isHttpsAddress(value),
          ),
      }).noUnknown(true),
    )
    .max(STREAM_LIMITS.LINKS_MAX, `at most ${STREAM_LIMITS.LINKS_MAX} links`)
    .optional();

/**
 * Every stream carries a scheduled start: it is the promise the catalogue
 * entry makes to viewers, and a row without one cannot be edited through the
 * console at all. Missing, null and '' are all the same refusal.
 */
const scheduledStartTimeField = () =>
  string()
    .required('scheduledStartTime is required and must be an ISO 8601 date-time')
    .test(
      'iso-date-time',
      'scheduledStartTime is required and must be an ISO 8601 date-time',
      (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)),
    );

/**
 * The stage the stream is broadcast on: a UUID, kept in lower case as the
 * stages table keeps it, or null for none. Absent leaves the stream's stage as
 * it is, so a client that does not know about stages cannot clear one. Whether
 * the stage takes streams, and whether this stream may change stage, is the
 * service's to say.
 */
const stageIdField = () =>
  string()
    .nullable()
    .optional()
    .transform((value: unknown) => (typeof value === 'string' ? value.toLowerCase() : value))
    .matches(UUID_RE, { message: 'stageId must be a UUID', excludeEmptyString: false });

export const streamInputSchema = object({
  title: string()
    .required()
    .trim()
    .min(1)
    .max(STREAM_LIMITS.TITLE_MAX, `title must be at most ${STREAM_LIMITS.TITLE_MAX} characters`),
  description: string()
    .required()
    .trim()
    .min(1)
    .max(STREAM_LIMITS.DESCRIPTION_MAX, `description must be at most ${STREAM_LIMITS.DESCRIPTION_MAX} characters`),
  tags: tagsField(),
  links: linksField(),
  mediaType: string<MediaType>()
    .required()
    .oneOf([...MEDIA_TYPES], `mediaType must be one of ${MEDIA_TYPES.join(', ')}`),
  scheduledStartTime: scheduledStartTimeField(),
  stageId: stageIdField(),
}).noUnknown(true);

export type StreamInputBody = InferType<typeof streamInputSchema>;

export const streamIdParamSchema = object({
  id: string().required().matches(UUID_RE, 'id must be a UUID'),
}).strict();

/**
 * A test stream's form: a title, a media type and a stage, which it needs to go live on. It takes no description,
 * tags, scheduled start or image, which are promises to viewers (`TestStreamInput`).
 */
export const testStreamInputSchema = object({
  title: string()
    .required()
    .trim()
    .min(1)
    .max(STREAM_LIMITS.TITLE_MAX, `title must be at most ${STREAM_LIMITS.TITLE_MAX} characters`),
  mediaType: string<MediaType>()
    .required()
    .oneOf([...MEDIA_TYPES], `mediaType must be one of ${MEDIA_TYPES.join(', ')}`),
  stageId: string()
    .required('stageId is required')
    .transform((value: unknown) => (typeof value === 'string' ? value.toLowerCase() : value))
    .matches(UUID_RE, 'stageId must be a UUID'),
}).noUnknown(true);

/**
 * An upload stream's form (`UploadStreamInput`): what any stream is created from, without a stage and a media type.
 * A body that names a stage, or a media type other than video, is refused, so no client takes an upload stream for
 * one a stage broadcasts.
 */
export const uploadStreamInputSchema = object({
  title: string()
    .required()
    .trim()
    .min(1)
    .max(STREAM_LIMITS.TITLE_MAX, `title must be at most ${STREAM_LIMITS.TITLE_MAX} characters`),
  description: string()
    .required()
    .trim()
    .min(1)
    .max(STREAM_LIMITS.DESCRIPTION_MAX, `description must be at most ${STREAM_LIMITS.DESCRIPTION_MAX} characters`),
  tags: tagsField(),
  scheduledStartTime: scheduledStartTimeField(),
  stageId: mixed().test(
    'no-stage',
    'an upload stream takes no stage',
    (value) => value === undefined || value === null,
  ),
  mediaType: mixed().test('video', 'an upload stream is video', (value) => value === undefined || value === 'video'),
}).noUnknown(true);

export type UploadStreamInputBody = InferType<typeof uploadStreamInputSchema>;

/**
 * A test stream's viewer address (`ViewerUrlInput`): an http or https address, or null or an empty one to clear it.
 * An address with a `viewerUrlProblem` is refused with that sentence.
 */
export const viewerUrlInputSchema = object({
  url: string()
    .nullable()
    .defined('url is required, null to clear the address')
    .test('viewer-url', (value, context) => {
      const url = (value ?? '').trim();
      if (url === '') return true;
      const problem = viewerUrlProblem(url);
      return problem === null ? true : context.createError({ message: problem });
    }),
}).noUnknown(true);

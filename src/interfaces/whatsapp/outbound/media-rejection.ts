import { Logger } from '@nestjs/common';
import { connection } from '../../redis/queues.js';
import { mediaRejected } from '../../../otel/metrics.js';
import { toLogId } from '../../../otel/pii.js';
import { reportDeliveryRejected } from '../../pp/outbound/outbound.service.js';
import type { OutboundMediaItemDto } from '../../pp/inbound/inbound.dto.js';

// Which media did WhatsApp refuse?
//
// WhatsApp accepts a send (HTTP 200 + reply wamid) and only later reports a
// 'failed' status webhook, e.g. 131053 "Media upload error", carrying just
// the reply wamid. Before this module nothing linked that wamid back to the
// media that was sent, so a broken asset (2026-07 CMYK matra JPEGs) failed
// for months without anyone knowing which file it was.
//
//  1. recordSentMedia — at send time, log + remember reply wamid → media.
//  2. handleMediaRejection — on a failed status, log the media it names,
//     count it, and once the same media row has failed for enough distinct
//     users, ask pp-sketch to take it out of service.

const logger = new Logger('MediaRejection');
const env = process.env.ENV ?? 'development';

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'sticker']);

// Long enough to cover a late status webhook and match Loki's ~14-day
// retention for cross-checking.
export const SENT_MEDIA_TTL_S = 14 * 24 * 60 * 60;
// Window for the rejection counters.
export const REJECTION_WINDOW_S = 7 * 24 * 60 * 60;

// WhatsApp status error codes that mean "this media cannot be delivered".
// 131053 is the one seen in prod; 131052 (download error) and 131051
// (unsupported type) are the same class of problem.
export const MEDIA_REJECTION_CODES = new Set([131051, 131052, 131053]);

// Take a row out of service only when the failure is clearly the media's
// fault, not one user's phone or network: ≥ 2 distinct users AND ≥ 3 failures.
export const MIN_DISTINCT_USERS = 2;
export const MIN_FAILURES = 3;

export interface SentMediaRecord {
  type: string;
  wa_media: string;
  mmid?: string;
  stid?: string;
  mime?: string;
  user: string; // hashed log id, never the phone number
}

export const sentMediaKey = (wamid: string): string =>
  `{wabot:${env}}:sent-media:${wamid}`;
const rejectUsersKey = (mmid: string): string =>
  `{wabot:${env}}:media-rejected:users:${mmid}`;
const rejectCountKey = (mmid: string): string =>
  `{wabot:${env}}:media-rejected:count:${mmid}`;
const reportedKey = (mmid: string): string =>
  `{wabot:${env}}:media-rejected:reported:${mmid}`;

// Never throws: observability must not break a send.
export async function recordSentMedia(opts: {
  wamid: string | null;
  user_id: string;
  item: OutboundMediaItemDto;
}): Promise<void> {
  const { item } = opts;
  if (!MEDIA_TYPES.has(item.type)) return;
  const record: SentMediaRecord = {
    type: item.type,
    wa_media: item.url ?? '',
    user: toLogId(opts.user_id),
    ...(item.media_metadata_id ? { mmid: item.media_metadata_id } : {}),
    ...(item.state_transition_id ? { stid: item.state_transition_id } : {}),
    ...(item.mime_type ? { mime: item.mime_type } : {}),
  };
  logger.log(
    `Sent media wamid=${opts.wamid ? toLogId(opts.wamid, 'm') : 'unknown'} type=${record.type} mmid=${record.mmid ?? 'unknown'} stid=${record.stid ?? 'unknown'} wa_media=${record.wa_media} user=${record.user}`,
  );
  if (!opts.wamid) return;
  try {
    await connection.set(
      sentMediaKey(opts.wamid),
      JSON.stringify(record),
      'EX',
      SENT_MEDIA_TTL_S,
    );
  } catch (err) {
    logger.warn(
      `sent-media record failed for wamid=${toLogId(opts.wamid, 'm')}: ${(err as Error).message}`,
    );
  }
}

export interface StatusError {
  code?: number;
  title?: string;
  message?: string;
  error_data?: { details?: string };
}

// Called for every 'failed' status. Never throws.
export async function handleMediaRejection(opts: {
  wamid: string;
  errors: StatusError[];
}): Promise<void> {
  const mediaError = opts.errors.find(
    (e) => e.code !== undefined && MEDIA_REJECTION_CODES.has(e.code),
  );
  if (!mediaError || mediaError.code === undefined) return;
  const code = mediaError.code;
  const detail =
    mediaError.error_data?.details ?? mediaError.message ?? mediaError.title;

  let record: SentMediaRecord | null = null;
  try {
    const raw = await connection.get(sentMediaKey(opts.wamid));
    record = raw ? (JSON.parse(raw) as SentMediaRecord) : null;
  } catch (err) {
    logger.warn(
      `sent-media lookup failed for wamid=${toLogId(opts.wamid, 'm')}: ${(err as Error).message}`,
    );
  }

  mediaRejected.add(1, {
    code: String(code),
    media_type: record?.type ?? 'unknown',
  });
  logger.error(
    `Media rejected code=${String(code)} type=${record?.type ?? 'unknown'} mmid=${record?.mmid ?? 'unknown'} stid=${record?.stid ?? 'unknown'} wa_media=${record?.wa_media ?? 'unknown'} user=${record?.user ?? 'unknown'} wamid=${toLogId(opts.wamid, 'm')} details="${detail ?? ''}"`,
  );

  if (!record?.mmid) return;
  const mmid = record.mmid;
  try {
    const results = await connection
      .multi()
      .sadd(rejectUsersKey(mmid), record.user)
      .expire(rejectUsersKey(mmid), REJECTION_WINDOW_S)
      .incr(rejectCountKey(mmid))
      .expire(rejectCountKey(mmid), REJECTION_WINDOW_S)
      .scard(rejectUsersKey(mmid))
      .exec();
    const failures = Number(results?.[2]?.[1] ?? 0);
    const users = Number(results?.[4]?.[1] ?? 0);
    if (users < MIN_DISTINCT_USERS || failures < MIN_FAILURES) return;

    // One report per media row per day, even if failures keep arriving.
    const first = await connection.set(
      reportedKey(mmid),
      '1',
      'EX',
      24 * 60 * 60,
      'NX',
    );
    if (first !== 'OK') return;
    const ok = await reportDeliveryRejected({
      media_metadata_id: mmid,
      code,
      failures,
      users,
      ...(detail ? { detail } : {}),
    });
    // Let the next failure retry the report if pp did not take it.
    if (!ok) await connection.del(reportedKey(mmid));
  } catch (err) {
    logger.warn(
      `media rejection tracking failed for mmid=${mmid}: ${(err as Error).message}`,
    );
  }
}

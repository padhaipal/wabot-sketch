import { Logger } from '@nestjs/common';
import { context, propagation } from '@opentelemetry/api';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Queue } from 'bullmq';
import { connection, createQueue, QUEUE_NAMES } from '../../redis/queues.js';
import {
  BAGGAGE_LOAD_TEST,
  BAGGAGE_TEST_PHASE,
} from '../../../otel/baggage-keys.js';
import {
  SENT_MARKER_TTL_S,
  USER_E2E_MAPPING_TTL_S,
  sentMarkerKey,
  userE2eKey,
  userE2eTurnKey,
  type UserE2eMapping,
} from '../../../otel/user-e2e.js';
import type { OtelCarrier } from '../../../otel/otel.dto.js';
import {
  buildE2eAttributes,
  buildOversizeTextAttributes,
  messageE2eDuration,
  oversizeTextBlocked,
} from '../../../otel/metrics.js';
import { toLogId } from '../../../otel/pii.js';
import type { OutboundMediaItemDto } from '../../pp/inbound/inbound.dto.js';
import type { SendMessageResultDto } from './outbound.dto.js';
import { recordSentMedia } from './media-rejection.js';

const logger = new Logger('WhatsAppOutboundService');

const env = process.env.ENV ?? 'development';

// Load-test stub. Phones with the configured prefix short-circuit the WA
// HTTPS call so artillery scenarios in staging.yml don't burn the WhatsApp
// service window or rack up Meta API spend. Redis claim/dedupe paths and
// otel baggage propagation still run end-to-end — only the outbound network
// call is replaced.
function getLoadTestPrefix(): string | null {
  const prefix = process.env.LOAD_TEST_PHONE_PREFIX;
  return prefix && prefix.length > 0 ? prefix : null;
}

function isLoadTestUser(userId: string | undefined): boolean {
  const prefix = getLoadTestPrefix();
  return (
    prefix !== null && typeof userId === 'string' && userId.startsWith(prefix)
  );
}

// Outbound paths that do not receive a user id (downloadMedia, uploadMedia)
// fall back to the W3C Baggage `padhaipal.load_test` entry, which the inbound
// processor sets based on the same LOAD_TEST_PHONE_PREFIX check. Caller MUST
// have wrapped this call in `context.with(ctxWithBaggage, …)` for the read
// to succeed; when no baggage is active the function returns false and the
// real outbound call proceeds — matching the documented "let it pass when
// the user phone number isn't reachable" semantic.
function isLoadTestContextActive(): boolean {
  const baggage = propagation.getBaggage(context.active());
  return baggage?.getEntry(BAGGAGE_LOAD_TEST)?.value === 'true';
}

async function loadTestDelay(): Promise<void> {
  const ms = 50 + Math.floor(Math.random() * 100);
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

// Spacing between the items of one outbound bundle — and after the last one —
// so multi-media turns land as distinct, ordered messages rather than a
// burst. Applied after every SUCCESSFUL item send in sendMessage and
// sendNotification (error paths return immediately); load-test traffic gets
// it too so measured e2e matches production pacing. Exported for specs.
export const INTER_ITEM_DELAY_MS = 500;

async function interItemDelay(): Promise<void> {
  await new Promise<void>((resolve) =>
    setTimeout(resolve, INTER_ITEM_DELAY_MS),
  );
}

function stubMediaStream(): {
  stream: NodeJS.ReadableStream;
  content_type: string;
} {
  // Single-byte buffer so downstream `pipe`/`stream`/length-aware code paths
  // see a non-empty but cheap stream during load tests.
  return {
    stream: Readable.from(Buffer.from([0x00])),
    content_type: 'application/octet-stream',
  };
}

function stubWaMediaUrl(): string {
  return `https://stub.load-test.invalid/media/${randomUUID()}`;
}

function stubOkResponse(): Response {
  return new Response(
    JSON.stringify({ messages: [{ id: `stub-${randomUUID()}` }] }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} environment variable is required.`);
  }
  return value;
}

function graphUrl(): string {
  return `https://graph.facebook.com/v21.0/${getRequiredEnv('PHONE_NUMBER_ID')}/messages`;
}

function authHeaders(): Record<string, string> {
  return {
    Authorization: `Bearer ${getRequiredEnv('WHATSAPP_ACCESS_TOKEN')}`,
    'Content-Type': 'application/json',
  };
}

export async function sendReadAndTypingIndicator(
  wamid: string,
  userId?: string,
): Promise<void> {
  if (isLoadTestUser(userId)) {
    await loadTestDelay();
    return;
  }

  const body = {
    messaging_product: 'whatsapp',
    status: 'read',
    message_id: wamid,
    typing_indicator: { type: 'text' },
  };

  const response = await fetch(graphUrl(), {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(
      `WhatsApp read/typing API returned ${String(response.status)}`,
    );
  }
}

function sanitizeForLog(raw: string): string {
  return raw
    .replace(/\+?\d{8,15}/g, '[REDACTED_PHONE]')
    .replace(
      /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
      '[REDACTED_EMAIL]',
    );
}

async function safeReadErrorBody(response: Response): Promise<string> {
  let text: string;
  try {
    text = await response.text();
  } catch {
    return '<body read failed>';
  }
  try {
    const parsed = JSON.parse(text) as {
      error?: {
        code?: number;
        type?: string;
        error_subcode?: number;
        fbtrace_id?: string;
        message?: string;
      };
    };
    const e = parsed.error ?? {};
    return JSON.stringify({
      code: e.code,
      type: e.type,
      error_subcode: e.error_subcode,
      fbtrace_id: e.fbtrace_id,
      message: e.message ? sanitizeForLog(e.message) : undefined,
    });
  } catch {
    return sanitizeForLog(text.slice(0, 500));
  }
}

// Atomically check both keys exist, then DEL only the inflight key.
// Returns the original PTTL (ms) of the inflight key on claim, 0 otherwise.
// Caller uses the PTTL to recreate the inflight key if the WhatsApp send
// fails, so a retry/timeout/fallback can claim again. The consec key is
// left intact and is only DEL'd by sendMessage on a successful send.
export const CLAIM_LUA = `
local e1 = redis.call('EXISTS', KEYS[1])
local e2 = redis.call('EXISTS', KEYS[2])
if e1 == 1 and e2 == 1 then
  local pttl = redis.call('PTTL', KEYS[1])
  redis.call('DEL', KEYS[1])
  if pttl < 0 then pttl = 25000 end
  return pttl
else
  return 0
end
`;

// WhatsApp Cloud API rejects text bodies over 4096 characters. Text bodies
// are the one runtime-generated media type (e.g. pp-sketch sentence prompts),
// so an oversize body is blocked here — dropping just the offending item and
// still delivering the rest of the bundle — rather than letting the whole
// send fail at Meta's end. Each block emits an ERROR log and increments the
// wabot.outbound.oversize_text_blocked counter. Length is counted in Unicode
// code points (Array.from), not UTF-16 units, to match Meta's "characters";
// for Devanagari (BMP) the two are identical.
export const TEXT_BODY_MAX_CHARS = 4096;

function dropOversizeTextItems(
  media: OutboundMediaItemDto[],
  user_id: string,
  path: 'sendMessage' | 'sendNotification',
): OutboundMediaItemDto[] {
  return media.filter((item, index) => {
    if (item.type !== 'text') return true;
    const length = Array.from(item.body ?? '').length;
    if (length <= TEXT_BODY_MAX_CHARS) return true;
    logger.error(
      `Blocked oversize text item for user ${toLogId(user_id)}: ${String(length)} chars > ${String(TEXT_BODY_MAX_CHARS)} cap (media[${String(index)}] of ${String(media.length)}, via ${path})`,
    );
    oversizeTextBlocked.add(1, buildOversizeTextAttributes(path));
    return false;
  });
}

// Meta caps for the components our published comprehension flow renders
// (developers.facebook.com/docs/whatsapp/flows/reference/components), applied
// once more at send time — the DTO validates, this truncates, so a malformed
// internal caller degrades instead of 400ing at Meta.
const FLOW_BODY_MAX_CHARS = 1024;
const FLOW_CTA_MAX_CHARS = 30;
const FLOW_QUESTION_MAX_CHARS = 4096;
const FLOW_PASSAGE_MAX_CHARS = 4096;
const FLOW_OPTION_TITLE_MAX_CHARS = 30;
const FLOW_OPTION_DESCRIPTION_MAX_CHARS = 300;

function buildWaPayload(opts: {
  user_id: string;
  item: OutboundMediaItemDto;
}): Record<string, unknown> {
  const base = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: opts.user_id,
    type: opts.item.type,
  };

  if (opts.item.type === 'text') {
    return { ...base, text: { body: opts.item.body } };
  }

  if (opts.item.type === 'flow') {
    // The only case where item type ≠ wire type: flows ride the interactive
    // message envelope. The asset is published once (scripts/publish-flow.ts)
    // and receives all dynamic content via flow_action_payload.data — a
    // single-screen navigate flow needs no data endpoint.
    const flow = opts.item.flow!;
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'flow',
        body: { text: flow.body.slice(0, FLOW_BODY_MAX_CHARS) },
        action: {
          name: 'flow',
          parameters: {
            flow_message_version: '3',
            flow_id: flow.flow_id,
            flow_cta: flow.cta.slice(0, FLOW_CTA_MAX_CHARS),
            flow_action: 'navigate',
            flow_action_payload: {
              screen: flow.screen,
              data: {
                // Passage-in-flow variant only (level 11+): the asset has a
                // TextBody bound to passage_text; the read-first asset has
                // none, so the key is omitted rather than sent empty.
                ...(flow.data.passage_text !== undefined && {
                  passage_text: flow.data.passage_text.slice(
                    0,
                    FLOW_PASSAGE_MAX_CHARS,
                  ),
                }),
                question_text: flow.data.question_text.slice(
                  0,
                  FLOW_QUESTION_MAX_CHARS,
                ),
                options: flow.data.options.map((option) => ({
                  id: option.id,
                  title: option.title.slice(0, FLOW_OPTION_TITLE_MAX_CHARS),
                  description: option.description.slice(
                    0,
                    FLOW_OPTION_DESCRIPTION_MAX_CHARS,
                  ),
                })),
              },
            },
          },
        },
      },
    };
  }

  if (opts.item.type === 'list') {
    // Caps are enforced by OutboundListDto (a longer value is a caller bug).
    const list = opts.item.list!;
    return {
      ...base,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: list.body },
        action: {
          button: list.button,
          sections: [
            {
              rows: list.rows.map((row) => ({
                id: row.id,
                title: row.title,
                ...(row.description && { description: row.description }),
              })),
            },
          ],
        },
      },
    };
  }

  const mediaObject = opts.item.url?.startsWith('http')
    ? { link: opts.item.url }
    : { id: opts.item.url };

  return { ...base, [opts.item.type]: mediaObject };
}

async function sendSingleItem(opts: {
  user_id: string;
  item: OutboundMediaItemDto;
}): Promise<Response> {
  if (isLoadTestUser(opts.user_id)) {
    await loadTestDelay();
    return stubOkResponse();
  }

  const deadline = Date.now() + 5_000;
  let delay = 500;

  for (;;) {
    const response = await fetch(graphUrl(), {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(buildWaPayload(opts)),
    });

    if (response.status >= 200 && response.status < 300) {
      return response;
    }

    if (response.status >= 400 && response.status < 500) {
      return response;
    }

    const remaining = deadline - Date.now();
    if (remaining <= delay) {
      logger.error(
        `WhatsApp 5XX persisted after retries for user ${toLogId(opts.user_id)}`,
      );
      return response;
    }

    logger.warn(
      `WhatsApp returned ${String(response.status)}, retrying in ${String(delay)}ms`,
    );
    await new Promise<void>((r) => setTimeout(r, delay));
    delay = Math.min(delay * 2, 5_000);
  }
}

function inferFallbackMediaType(url: string): 'audio' | 'video' {
  const lower = url.toLowerCase();
  if (/\.(mp3|ogg|opus|aac|m4a)(\?|$)/.test(lower)) {
    return 'audio';
  }
  return 'video';
}

// Direct WhatsApp send for the fallback message — bypasses claim/inflight
// machinery so it works even when the inflight key cannot be recreated.
async function sendFallbackRaw(user_id: string): Promise<boolean> {
  if (isLoadTestUser(user_id)) {
    await loadTestDelay();
    return true;
  }
  const fallbackUrl = process.env.FALL_BACK_MESSAGE_PUBLIC_URL;
  if (!fallbackUrl) {
    logger.error(
      `FALL_BACK_MESSAGE_PUBLIC_URL not configured — cannot send fallback for user ${toLogId(user_id)}`,
    );
    return false;
  }
  try {
    const type = inferFallbackMediaType(fallbackUrl);
    const response = await fetch(graphUrl(), {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: user_id,
        type,
        [type]: { link: fallbackUrl },
      }),
    });
    if (response.status >= 200 && response.status < 300) return true;
    const errBody = await safeReadErrorBody(response);
    logger.warn(
      `Fallback returned ${String(response.status)} for user ${toLogId(user_id)}: ${errBody}`,
    );
    return false;
  } catch (err) {
    logger.warn(
      `Fallback threw for user ${toLogId(user_id)}: ${(err as Error).message}`,
    );
    return false;
  }
}

async function sendFallbackWithRetry(user_id: string): Promise<void> {
  if (await sendFallbackRaw(user_id)) {
    logger.log(`Fallback delivered for user ${toLogId(user_id)}`);
    return;
  }
  // Spec: if first attempt fails, wait 1s and retry once.
  await new Promise<void>((r) => setTimeout(r, 1000));
  if (await sendFallbackRaw(user_id)) {
    logger.log(`Fallback delivered (2nd attempt) for user ${toLogId(user_id)}`);
    return;
  }
  logger.error(
    `Fallback failed twice for user ${toLogId(user_id)} — giving up`,
  );
}

async function recreateInflightWithRetry(
  inflightKey: string,
  ttlMs: number,
  user_id: string,
): Promise<boolean> {
  try {
    await connection.set(inflightKey, '1', 'PX', ttlMs);
    return true;
  } catch (err) {
    logger.warn(
      `Inflight recreate failed (1st attempt) for user ${toLogId(user_id)}: ${(err as Error).message}`,
    );
  }
  try {
    await connection.set(inflightKey, '1', 'PX', ttlMs);
    return true;
  } catch (err) {
    logger.error(
      `Inflight recreate failed (2nd attempt) for user ${toLogId(user_id)}: ${(err as Error).message}`,
    );
    return false;
  }
}

async function deleteConsecutiveWithRetry(
  consecutiveKey: string,
  user_id: string,
): Promise<void> {
  try {
    await connection.del(consecutiveKey);
    return;
  } catch (err) {
    logger.warn(
      `Consec delete failed (1st attempt) for user ${toLogId(user_id)}: ${(err as Error).message}`,
    );
  }
  try {
    await connection.del(consecutiveKey);
  } catch (err) {
    logger.error(
      `Consec delete failed (2nd attempt) for user ${toLogId(user_id)} — giving up (TTL will expire): ${(err as Error).message}`,
    );
  }
}

// ─── user_e2e plumbing (observability only — no send behavior changes) ──────

// Reads the reply wamid Meta returns for a successful send. Consuming the
// body here is safe: nothing else reads success-response bodies.
async function extractReplyWamid(
  response: Response,
  user_id: string,
): Promise<string | null> {
  try {
    const body = (await response.json()) as { messages?: { id?: string }[] };
    return body.messages?.[0]?.id ?? null;
  } catch {
    logger.warn(
      `Could not parse reply wamid from WA response for user ${toLogId(user_id)} — user_e2e / sent-media tracking skipped for this item`,
    );
    return null;
  }
}

// user_e2e is time-to-FIRST-response: only the first sendMessage call of a
// turn may create a mapping (multi-part replies and post-timeout sends for
// the same inbound wamid would otherwise each record a sample and skew the
// histogram toward the slowest part). NX on the turn key decides who is
// first. Non-fatal: on Redis failure we DON'T map (missing one sample
// beats double-counting a turn).
async function claimUserE2eTurn(opts: {
  originalWamid: string;
  user_id: string;
}): Promise<boolean> {
  try {
    const res = await connection.set(
      userE2eTurnKey(opts.originalWamid),
      '1',
      'EX',
      USER_E2E_MAPPING_TTL_S,
      'NX',
    );
    return res === 'OK';
  } catch (err) {
    logger.warn(
      `user_e2e turn claim failed for user ${toLogId(opts.user_id)}: ${(err as Error).message}`,
    );
    return false;
  }
}

// Non-fatal: a lost mapping means one missing user_e2e sample, never a
// failed send.
async function storeUserE2eMapping(opts: {
  replyWamid: string;
  mapping: UserE2eMapping;
  user_id: string;
}): Promise<void> {
  try {
    await connection.set(
      userE2eKey(opts.replyWamid),
      JSON.stringify(opts.mapping),
      'EX',
      USER_E2E_MAPPING_TTL_S,
    );
  } catch (err) {
    logger.warn(
      `user_e2e mapping write failed for user ${toLogId(opts.user_id)}: ${(err as Error).message}`,
    );
  }
}

// Load-test stub parity: real recipients produce a delivered-status webhook
// from Meta; stubbed sends synthesize one ~750 ms later through the SAME
// process-status pipeline so user_e2e semantics match production exactly.
const SYNTHETIC_STATUS_DELAY_MS = 750;
let syntheticStatusQueue: Queue | null = null;
function enqueueSyntheticDeliveredStatus(opts: {
  replyWamid: string;
  user_id: string;
}): void {
  try {
    // Lazy: only load-test traffic ever needs this queue handle. createQueue
    // is stubbed to null in unit specs — guard rather than crash.
    syntheticStatusQueue ??= createQueue(QUEUE_NAMES.PROCESS_STATUS);
  } catch {
    return;
  }
  if (!syntheticStatusQueue) return;
  const carrier: OtelCarrier = {};
  propagation.inject(context.active(), carrier);
  const deliveredAtS = Math.round(
    (Date.now() + SYNTHETIC_STATUS_DELAY_MS) / 1000,
  );
  syntheticStatusQueue
    .add(
      'status',
      {
        otel: { carrier },
        status: {
          id: opts.replyWamid,
          status: 'delivered',
          timestamp: String(deliveredAtS),
          recipient_id: opts.user_id,
        },
      },
      { delay: SYNTHETIC_STATUS_DELAY_MS },
    )
    .catch((err: unknown) => {
      logger.warn(
        `Synthetic delivered-status enqueue failed for user ${toLogId(opts.user_id)}: ${(err as Error).message}`,
      );
    });
}

export async function sendMessage(opts: {
  user_id: string;
  wamid: string;
  consecutive: boolean | undefined;
  media: OutboundMediaItemDto[];
  // Labels the user_e2e sample this send may produce. 'fallback' = the
  // apology/timeout message — delivered on time but still a product
  // failure, so the SLO must be able to separate it. Observability-only:
  // send behavior does not branch on it.
  reply_kind?: 'real' | 'fallback';
}): Promise<{ status: number; body: SendMessageResultDto }> {
  // Read W3C Baggage from the active context. processMessage /
  // processMessageTimeout / pp/inbound/inbound.controller all wrap the call to
  // sendMessage in context.with(ctxWithBaggage, ...) so context.active() here
  // returns the enriched context — see otel/metrics.prompt.md for the full
  // propagation chain. If the baggage is missing, we warn and skip the metric
  // (self-monitoring signal: persistent WARN volume = propagation is broken).
  const baggage = propagation.getBaggage(context.active());
  const tsRaw = baggage?.getEntry('wabot.msg.ts_ms')?.value;
  const originalTsMs = tsRaw ? parseInt(tsRaw, 10) : undefined;
  const baggageLoadTest =
    baggage?.getEntry(BAGGAGE_LOAD_TEST)?.value ?? 'false';
  const baggageTestPhase = baggage?.getEntry(BAGGAGE_TEST_PHASE)?.value;
  if (originalTsMs === undefined || Number.isNaN(originalTsMs)) {
    logger.warn(
      `Missing wabot.msg.ts_ms baggage in sendMessage for user ${toLogId(opts.user_id)}, wamid=${toLogId(opts.wamid, 'm')} — delivery latency metric will not be recorded`,
    );
  }

  const recordDeliveryOutcome = (
    outcome: 'delivered' | 'inflight-expired' | 'whatsapp-error',
  ): void => {
    if (originalTsMs === undefined || Number.isNaN(originalTsMs)) return;
    messageE2eDuration.record(
      Date.now() - originalTsMs,
      buildE2eAttributes(outcome),
    );
  };

  // Filter BEFORE the inflight claim: if the whole bundle is oversize text,
  // returning here leaves the inflight key intact so the timeout machinery
  // can still deliver the fallback — consuming the claim and sending nothing
  // would report success while the student receives silence.
  const media = dropOversizeTextItems(opts.media, opts.user_id, 'sendMessage');
  if (media.length === 0 && opts.media.length > 0) {
    return {
      status: 200,
      body: { delivered: false, reason: 'oversize-text-blocked' },
    };
  }

  let inflightKey: string | null = null;
  let consecutiveKey: string | null = null;
  let claimedTtlMs = 0;
  let claimAtMs = 0;

  if (!opts.consecutive) {
    inflightKey = `{wabot:${env}}:inflight:user-id:${opts.user_id}:wamid:${opts.wamid}`;
    consecutiveKey = `{wabot:${env}}:consecutive-check:user-id:${opts.user_id}`;

    const claim = (await connection.eval(
      CLAIM_LUA,
      2,
      inflightKey,
      consecutiveKey,
    )) as number;

    if (claim === 0) {
      // Either key absent: another invocation already claimed and sent
      // (benign race — typically the +20 s timeout job firing after the
      // reply went out) OR the keys were never set / already expired. The
      // sent marker distinguishes the two so the e2e histogram only counts
      // inflight-expired when the user actually got nothing; before this
      // gate EVERY delivered message also recorded a bogus ~20 s
      // inflight-expired sample (the fake 24 s p95 of 2026-07-08).
      let alreadySent = false;
      try {
        alreadySent =
          (await connection.get(sentMarkerKey(opts.wamid))) !== null;
      } catch {
        // Marker unreadable — fall through to the old (over-counting)
        // behavior rather than under-count a real expiry.
      }
      if (alreadySent) {
        logger.log(
          `Inflight already claimed and sent for user ${toLogId(opts.user_id)}, wamid ${toLogId(opts.wamid, 'm')} — benign timeout race`,
        );
      } else {
        logger.warn(
          `Inflight window expired (no delivery) for user ${toLogId(opts.user_id)}, wamid ${toLogId(opts.wamid, 'm')}`,
        );
        recordDeliveryOutcome('inflight-expired');
      }
      return {
        status: 200,
        body: { delivered: false, reason: 'inflight-expired' },
      };
    }

    claimedTtlMs = claim;
    claimAtMs = Date.now();
  }

  let firstReplyWamid: string | null = null;
  for (const item of media) {
    const response = await sendSingleItem({
      user_id: opts.user_id,
      item,
    });

    if (response.status >= 400) {
      const errBody = await safeReadErrorBody(response);
      logger.error(
        `WhatsApp returned ${String(response.status)} for user ${toLogId(opts.user_id)}: ${errBody}`,
      );

      // Recover inflight so a retry / timeout job / fallback can claim again.
      // consecutiveKey was never deleted at claim — it's still present.
      if (inflightKey) {
        const remainingMs = claimedTtlMs - (Date.now() - claimAtMs);
        let recreated = false;
        if (remainingMs > 0) {
          recreated = await recreateInflightWithRetry(
            inflightKey,
            remainingMs,
            opts.user_id,
          );
        } else {
          logger.warn(
            `Inflight TTL exhausted by WA round-trip (elapsed=${String(
              Date.now() - claimAtMs,
            )}ms, original=${String(claimedTtlMs)}ms) for user ${toLogId(opts.user_id)}`,
          );
        }
        if (!recreated) {
          await sendFallbackWithRetry(opts.user_id);
        }
      }

      recordDeliveryOutcome('whatsapp-error');
      return {
        status: response.status,
        body: { delivered: false, reason: 'whatsapp-error' as const },
      };
    }

    // Every item's reply wamid is read (the body can only be consumed once)
    // so a later 'failed' status can be traced to the media that was sent.
    const replyWamid = await extractReplyWamid(response, opts.user_id);
    await recordSentMedia({ wamid: replyWamid, user_id: opts.user_id, item });

    // user_e2e is defined against the FIRST reply item of the turn
    // (time-to-first-response); later items of the same turn are ignored.
    if (
      firstReplyWamid === null &&
      originalTsMs !== undefined &&
      !Number.isNaN(originalTsMs)
    ) {
      firstReplyWamid = replyWamid;
      if (
        firstReplyWamid &&
        (await claimUserE2eTurn({
          originalWamid: opts.wamid,
          user_id: opts.user_id,
        }))
      ) {
        await storeUserE2eMapping({
          replyWamid: firstReplyWamid,
          mapping: {
            ts: originalTsMs,
            lt: baggageLoadTest,
            ...(baggageTestPhase ? { tp: baggageTestPhase } : {}),
            ...(opts.reply_kind === 'fallback' ? { rk: 'fallback' } : {}),
          },
          user_id: opts.user_id,
        });
        if (isLoadTestUser(opts.user_id)) {
          enqueueSyntheticDeliveredStatus({
            replyWamid: firstReplyWamid,
            user_id: opts.user_id,
          });
        }
      }
    }

    await interItemDelay();
  }

  // All sends succeeded. Release the per-user consec lock.
  if (consecutiveKey) {
    await deleteConsecutiveWithRetry(consecutiveKey, opts.user_id);
  }

  // Marker consumed by the +20 s timeout job's claim miss (see claim === 0
  // above). Non-fatal: losing it degrades to the old double-record, never
  // affects the send.
  try {
    await connection.set(
      sentMarkerKey(opts.wamid),
      '1',
      'EX',
      SENT_MARKER_TTL_S,
    );
  } catch (err) {
    logger.warn(
      `Sent-marker write failed for user ${toLogId(opts.user_id)}: ${(err as Error).message}`,
    );
  }

  recordDeliveryOutcome('delivered');
  return { status: 200, body: { delivered: true } };
}

export interface SendNotificationResult {
  status: number;
  delivered: boolean;
  error_code?: number;
}

export async function sendNotification(opts: {
  user_id: string;
  media: OutboundMediaItemDto[];
}): Promise<SendNotificationResult> {
  // Filter before the load-test stub so both entry points count oversize
  // blocks identically (the load_test metric attribute segments them).
  const media = dropOversizeTextItems(
    opts.media,
    opts.user_id,
    'sendNotification',
  );
  if (media.length === 0 && opts.media.length > 0) {
    return { status: 200, delivered: false };
  }

  if (isLoadTestUser(opts.user_id)) {
    await loadTestDelay();
    return { status: 200, delivered: true };
  }

  for (const item of media) {
    const payload = buildWaPayload({ user_id: opts.user_id, item });
    const response = await fetch(graphUrl(), {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      let body: { error?: { code?: number; message?: string } } = {};
      try {
        body = (await response.json()) as typeof body;
      } catch {
        // response body wasn't JSON
      }

      const errorCode = body.error?.code;

      if (errorCode === 130429) {
        logger.warn(
          `WhatsApp rate-limit (130429) for user ${toLogId(opts.user_id)}`,
        );
        return { status: 429, delivered: false, error_code: 130429 };
      }

      if (errorCode === 131047) {
        logger.error(
          `Message failed: outside 24-hour window (131047) for user ${toLogId(opts.user_id)}`,
        );
        return { status: 403, delivered: false, error_code: 131047 };
      }

      logger.error(
        `WhatsApp returned ${String(response.status)} for notification to user ${toLogId(opts.user_id)}: ${body.error?.message ?? 'unknown'}`,
      );
      return {
        status: response.status,
        delivered: false,
        error_code: errorCode,
      };
    }

    await recordSentMedia({
      wamid: await extractReplyWamid(response, opts.user_id),
      user_id: opts.user_id,
      item,
    });

    await interItemDelay();
  }

  return { status: 200, delivered: true };
}

export async function downloadMedia(
  mediaUrl: string,
  userExternalId?: string,
): Promise<{ stream: NodeJS.ReadableStream; content_type: string }> {
  // Prefix gate — same predicate as sendMessage/sendNotification. The baggage
  // check remains as a transitional fallback until pp-sketch passes
  // user_external_id on every call; slated for removal after that deploy.
  if (isLoadTestUser(userExternalId) || isLoadTestContextActive()) {
    logger.debug(
      `downloadMedia stubbed (load-test) user=${userExternalId ? toLogId(userExternalId) : '(baggage)'}`,
    );
    await loadTestDelay();
    return stubMediaStream();
  }

  const response = await fetch(mediaUrl, {
    headers: {
      Authorization: `Bearer ${getRequiredEnv('WHATSAPP_ACCESS_TOKEN')}`,
    },
  });

  if (response.status === 404) {
    logger.warn(`Media URL returned 404 (likely expired): ${mediaUrl}`);
    throw new Error('Media URL returned 404');
  }

  if (!response.ok) {
    logger.warn(`Media URL returned ${String(response.status)}: ${mediaUrl}`);
    throw new Error(`Media download failed with ${String(response.status)}`);
  }

  const contentType =
    response.headers.get('content-type') ?? 'application/octet-stream';
  const body = response.body;
  if (!body) {
    throw new Error('Response body is null');
  }

  return {
    stream: body as unknown as NodeJS.ReadableStream,
    content_type: contentType,
  };
}

export async function uploadMedia(opts: {
  data: Buffer;
  content_type: string;
  media_type: string;
  // Set when the media belongs to a user (e.g. report-card preloads); absent
  // for library media (static uploads, gen pipelines) which must hit the real
  // API. Load-test users short-circuit.
  user_external_id?: string;
}): Promise<{ wa_media_url: string }> {
  // Prefix gate + transitional baggage fallback (see downloadMedia note).
  if (isLoadTestUser(opts.user_external_id) || isLoadTestContextActive()) {
    logger.debug(
      `uploadMedia stubbed (load-test) user=${opts.user_external_id ? toLogId(opts.user_external_id) : '(baggage)'}`,
    );
    await loadTestDelay();
    return { wa_media_url: stubWaMediaUrl() };
  }

  const mimeExtensionMap: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
  };
  const fallbackByMediaType: Record<string, string> = {
    audio: 'mp3',
    video: 'mp4',
    image: 'jpg',
    sticker: 'webp',
  };
  const ext =
    mimeExtensionMap[opts.content_type] ??
    fallbackByMediaType[opts.media_type] ??
    'bin';
  const filename = `upload.${ext}`;

  const form = new FormData();
  form.append(
    'file',
    new Blob([new Uint8Array(opts.data)], { type: opts.content_type }),
    filename,
  );
  form.append('type', opts.content_type);
  form.append('messaging_product', 'whatsapp');

  const url = `https://graph.facebook.com/v21.0/${getRequiredEnv('PHONE_NUMBER_ID')}/media`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getRequiredEnv('WHATSAPP_ACCESS_TOKEN')}`,
    },
    body: form,
  });

  if (response.status >= 400 && response.status < 500) {
    const text = await response.text();
    logger.error(`Upload media 4XX: ${text}`);
    throw new Error(`Upload failed with ${String(response.status)}`);
  }

  if (response.status >= 500) {
    const text = await response.text();
    logger.warn(`Upload media 5XX: ${text}`);
    throw new Error(`Upload failed with ${String(response.status)}`);
  }

  const json = (await response.json()) as { id: string };
  return { wa_media_url: json.id };
}

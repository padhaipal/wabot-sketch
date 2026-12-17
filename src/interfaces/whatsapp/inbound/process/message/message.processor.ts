import { Logger } from '@nestjs/common';
import {
  context,
  propagation,
  SpanStatusCode,
  trace,
  type Context,
} from '@opentelemetry/api';
import type { Job, Processor, Queue } from 'bullmq';
import type { OtelCarrier } from '../../../../../otel/otel.dto.js';
import {
  connection,
  createQueue,
  QUEUE_NAMES,
} from '../../../../redis/queues.js';
import { validateJobData } from '../../../../../validation/validate-job.js';
import * as waOutbound from '../../../outbound/outbound.service.js';
import * as ppOutbound from '../../../../pp/outbound/outbound.service.js';
import {
  buildE2eAttributes,
  messageE2eDuration,
} from '../../../../../otel/metrics.js';
import { BAGGAGE_LOAD_TEST } from '../../../../../otel/baggage-keys.js';
import { toLogId } from '../../../../../otel/pii.js';
import { MessageJobDto } from './message.dto.js';

const logger = new Logger('MessageProcessor');
const tracer = trace.getTracer('message-processor');

const env = process.env.ENV ?? 'development';
const DEDUPE_TTL_SECONDS = 604_800; // 7 days

const timeoutQueue: Queue = createQueue(QUEUE_NAMES.PROCESS_MESSAGE_TIMEOUT);

const CONSECUTIVE_CHECK_LUA = `
local result = redis.call('SET', KEYS[1], '1', 'NX', 'EX', 25)
if result then
  redis.call('SET', KEYS[2], '1', 'EX', 25)
  return 0
else
  return 1
end
`;

async function redisWithRetry<T>(opts: {
  operation: () => Promise<T>;
  label: string;
}): Promise<T> {
  const deadline = Date.now() + 10_000;
  let delay = 500;

  for (;;) {
    try {
      return await opts.operation();
    } catch (error: unknown) {
      const remaining = deadline - Date.now();
      if (remaining <= delay) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error(`Redis ${opts.label} failed after retries: ${detail}`);
        throw error;
      }

      logger.warn(`Redis ${opts.label} failed, retrying in ${String(delay)}ms`);
      await new Promise<void>((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

function inferMediaType(url: string): 'audio' | 'video' {
  const lower = url.toLowerCase();
  if (/\.(mp3|ogg|opus|aac|m4a)(\?|$)/.test(lower)) {
    return 'audio';
  }
  return 'video';
}

function buildFallbackMedia(): { type: 'audio' | 'video'; url: string }[] {
  const url = process.env.FALL_BACK_MESSAGE_PUBLIC_URL;
  if (!url) {
    logger.error('FALL_BACK_MESSAGE_PUBLIC_URL is not configured.');
    return [];
  }
  return [{ type: inferMediaType(url), url }];
}

async function sendFallback(opts: {
  userId: string;
  wamid: string;
  // Context carrying W3C Baggage (e.g. wabot.msg.ts_ms) so sendMessage can
  // record accurate user-perceived delivery latency. Wrap the sendMessage
  // call in context.with(ctx, ...) so propagation.getBaggage(context.active())
  // inside sendMessage returns the enriched baggage.
  ctx: Context;
}): Promise<void> {
  const media = buildFallbackMedia();
  if (media.length === 0) {
    logger.error(
      `Cannot send fallback for user ${toLogId(opts.userId)}: FALL_BACK_MESSAGE_PUBLIC_URL is not configured`,
    );
    return;
  }

  try {
    const result = await context.with(opts.ctx, () =>
      waOutbound.sendMessage({
        user_id: opts.userId,
        wamid: opts.wamid,
        consecutive: false,
        media,
        reply_kind: 'fallback',
      }),
    );
    if (result.body.delivered) {
      logger.log(`Fallback delivered for user ${toLogId(opts.userId)}`);
    } else {
      logger.warn(
        `Fallback NOT delivered for user ${toLogId(opts.userId)}, wamid=${toLogId(opts.wamid, 'm')}, reason=${result.body.reason ?? 'unknown'}`,
      );
    }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(
      `Fallback message failed for user ${toLogId(opts.userId)}: ${detail}`,
    );
  }
}

async function dedupeMessage(wamid: string): Promise<boolean> {
  const key = `{wabot:${env}}:dedupe:wamid:${wamid}`;
  const result = await redisWithRetry({
    operation: () => connection.set(key, '1', 'EX', DEDUPE_TTL_SECONDS, 'NX'),
    label: 'dedupe',
  });
  return result === 'OK';
}

async function enqueueTimeout(opts: {
  userId: string;
  wamid: string;
  messageTimestamp: string;
  carrier: OtelCarrier;
}): Promise<void> {
  const timestampMs = parseInt(opts.messageTimestamp, 10) * 1000;
  const delay = Math.max(0, timestampMs + 20_000 - Date.now());

  const deadline = Date.now() + 10_000;
  let retryDelay = 500;

  for (;;) {
    try {
      await timeoutQueue.add(
        'timeout',
        {
          otel: { carrier: opts.carrier },
          userId: opts.userId,
          wamid: opts.wamid,
        },
        { delay },
      );
      return;
    } catch (error: unknown) {
      const remaining = deadline - Date.now();
      if (remaining <= retryDelay) {
        const detail = error instanceof Error ? error.message : String(error);
        logger.error(`Failed to enqueue timeout job after retries: ${detail}`);
        throw new Error('Failed to enqueue timeout job');
      }

      logger.warn(
        `Timeout enqueue failed, retrying in ${String(retryDelay)}ms`,
      );
      await new Promise<void>((r) => setTimeout(r, retryDelay));
      retryDelay = Math.min(retryDelay * 2, 10_000);
    }
  }
}

async function checkConsecutive(opts: {
  userId: string;
  wamid: string;
}): Promise<boolean> {
  const consecutiveKey = `{wabot:${env}}:consecutive-check:user-id:${opts.userId}`;
  const inflightKey = `{wabot:${env}}:inflight:user-id:${opts.userId}:wamid:${opts.wamid}`;

  const result = await redisWithRetry({
    operation: () =>
      connection.eval(
        CONSECUTIVE_CHECK_LUA,
        2,
        consecutiveKey,
        inflightKey,
      ) as Promise<number>,
    label: 'consecutive-check',
  });

  return result === 1;
}

export const processMessage: Processor = async (job: Job): Promise<void> => {
  const parentCtx = propagation.extract(
    context.active(),
    (job.data as { otel?: { carrier?: OtelCarrier } })?.otel?.carrier ?? {},
  );
  const span = tracer.startSpan('process-message', {}, parentCtx);
  const ctx = trace.setSpan(parentCtx, span);

  try {
    const result = validateJobData(MessageJobDto, job.data);
    if (!result.success) {
      logger.error(
        `Invalid message job data [job=${job.id}]: ${result.errors.join('; ')}`,
      );
      throw new Error('Invalid message job data');
    }

    const { message } = result.dto;
    const userId = message.from;
    const wamid = message.id;
    const messageTimestampMs = parseInt(message.timestamp, 10) * 1000;

    span.setAttribute('wamid', toLogId(wamid, 'm'));
    span.setAttribute('message.type', message.type);

    // Attach the original WhatsApp message timestamp (and wamid) as W3C Baggage
    // so every downstream hop — the pp-sketch round trip AND the outbound
    // WhatsApp send from this process — can read it via context.active() and
    // record a true user-perceived delivery latency without threading the
    // timestamp through DTOs. See otel/metrics.prompt.md.
    const loadTestPrefix = process.env.LOAD_TEST_PHONE_PREFIX;
    const isLoadTest =
      typeof loadTestPrefix === 'string' &&
      loadTestPrefix.length > 0 &&
      userId.startsWith(loadTestPrefix);
    const baggage = (propagation.getBaggage(ctx) ?? propagation.createBaggage())
      .setEntry('wabot.msg.ts_ms', { value: String(messageTimestampMs) })
      .setEntry('wabot.msg.wamid', { value: toLogId(wamid, 'm') })
      .setEntry(BAGGAGE_LOAD_TEST, { value: isLoadTest ? 'true' : 'false' });
    const ctxWithBaggage = propagation.setBaggage(ctx, baggage);

    // Activate ctxWithBaggage as the active context so every auto-instrumented
    // span (Redis SET/EVAL inside dedupeMessage / checkConsecutive,
    // BullMQ addJob inside enqueueTimeout, the HTTP POST inside
    // ppOutbound.sendMessage) becomes a child of `process-message` instead of
    // floating to whatever was active before. Without this wrap the trace
    // shows only INFLIGHT_DEL_LUA spans and we can't tell whether
    // CONSECUTIVE_CHECK_LUA actually executed.
    await context.with(ctxWithBaggage, async () => {
      let isNew: boolean;
      try {
        isNew = await dedupeMessage(wamid);
      } catch {
        await sendFallback({ userId, wamid, ctx: ctxWithBaggage });
        messageE2eDuration.record(
          Date.now() - messageTimestampMs,
          buildE2eAttributes('fallback'),
        );
        throw new Error('Redis dedupe unavailable');
      }

      if (!isNew) {
        logger.log(`Duplicate message ignored: wamid=${toLogId(wamid, 'm')}`);
        return;
      }

      // Inject from ctxWithBaggage (not ctx) so the carrier propagates both
      // trace parent AND baggage to pp-sketch and onwards through the queue.
      const carrier: OtelCarrier = {};
      propagation.inject(ctxWithBaggage, carrier);

      const readReceiptPromise = waOutbound
        .sendReadAndTypingIndicator(wamid, userId)
        .catch((error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          logger.warn(
            `Read/typing indicator failed for wamid=${toLogId(wamid, 'm')}: ${detail}`,
          );
        });

      // No timeout fallback for interactive (flow-tap) messages: pp-sketch
      // legitimately answers some taps with silence (stale/duplicate flow
      // submissions), and a fallback video 20s after a button tap would read
      // as noise. Voice/text messages keep the fallback safety net.
      const timeoutPromise =
        message.type === 'interactive'
          ? Promise.resolve()
          : enqueueTimeout({
              userId,
              wamid,
              messageTimestamp: message.timestamp,
              carrier,
            });

      const [, timeoutResult] = await Promise.allSettled([
        readReceiptPromise,
        timeoutPromise,
      ]);

      if (timeoutResult.status === 'rejected') {
        throw new Error('Failed to enqueue timeout job');
      }

      let isConsecutive: boolean;
      try {
        isConsecutive = await checkConsecutive({ userId, wamid });
      } catch {
        await sendFallback({ userId, wamid, ctx: ctxWithBaggage });
        messageE2eDuration.record(
          Date.now() - messageTimestampMs,
          buildE2eAttributes('fallback'),
        );
        throw new Error('Redis consecutive-check unavailable');
      }

      const ppStatus = await ppOutbound.sendMessage({
        otel: { carrier },
        message,
        consecutive: isConsecutive,
      });

      if (ppStatus >= 200 && ppStatus < 300) {
        logger.log(
          `PP accepted message wamid=${toLogId(wamid, 'm')}, status=${String(ppStatus)}`,
        );
        messageE2eDuration.record(
          Date.now() - messageTimestampMs,
          buildE2eAttributes('success'),
        );
        return;
      }

      logger.error(
        `PP returned ${String(ppStatus)} for wamid=${toLogId(wamid, 'm')}`,
      );
      await sendFallback({ userId, wamid, ctx: ctxWithBaggage });
      messageE2eDuration.record(
        Date.now() - messageTimestampMs,
        buildE2eAttributes('fallback'),
      );
      throw new Error(`PP returned ${String(ppStatus)}`);
    });
  } catch (error: unknown) {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: error instanceof Error ? error.message : String(error),
    });
    span.recordException(
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error;
  } finally {
    span.end();
  }
};

export const processMessageTimeout: Processor = async (
  job: Job,
): Promise<void> => {
  const data = job.data as {
    otel?: { carrier?: OtelCarrier };
    userId?: string;
    wamid?: string;
  };

  const parentCtx = propagation.extract(
    context.active(),
    data.otel?.carrier ?? {},
  );
  const span = tracer.startSpan('process-message-timeout', {}, parentCtx);
  // ctx carries parentCtx's baggage (wabot.msg.ts_ms, wabot.msg.wamid —
  // injected by processMessage when it enqueued this job) plus the new span.
  // Activating this ctx around sendMessage lets the outbound service read
  // the original WhatsApp timestamp and record a true delivery latency.
  const ctx = trace.setSpan(parentCtx, span);

  try {
    const userId = data.userId;
    const wamid = data.wamid;

    if (!userId || !wamid) {
      logger.error(
        `Invalid timeout job data [job=${job.id}]: missing userId or wamid`,
      );
      throw new Error('Invalid timeout job data');
    }

    const result = await context.with(ctx, () =>
      waOutbound.sendMessage({
        user_id: userId,
        wamid,
        consecutive: false,
        media: buildFallbackMedia(),
        reply_kind: 'fallback',
      }),
    );

    if (result.body.delivered) {
      logger.log(`Timeout fallback delivered for user ${toLogId(userId)}`);
    } else {
      logger.warn(
        `Timeout fallback NOT delivered for user ${toLogId(userId)}, wamid=${toLogId(wamid, 'm')}, reason=${result.body.reason ?? 'unknown'}`,
      );
    }
  } catch (error: unknown) {
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: error instanceof Error ? error.message : String(error),
    });
    span.recordException(
      error instanceof Error ? error : new Error(String(error)),
    );
    throw error;
  } finally {
    span.end();
  }
};

import { Logger } from '@nestjs/common';
import { toLogId } from '../../../otel/pii.js';
import type { OtelCarrierDto } from '../../../otel/otel.dto.js';
import type { MessageDto } from '../../whatsapp/inbound/process/message/message.dto.js';

const logger = new Logger('PpOutboundService');

export async function sendMessage(opts: {
  otel: OtelCarrierDto;
  message: MessageDto;
  consecutive?: boolean;
}): Promise<number> {
  const baseUrl = process.env.PP_INTERNAL_BASE_URL;
  if (!baseUrl) {
    logger.error('PP_INTERNAL_BASE_URL is not configured.');
    return 500;
  }
  // pp's inbound route is behind its API-key guard; this is wabot's badge
  // (pp env WABOT_INBOUND_API_KEY). Fail closed: without it pp would 401
  // every turn, so say so here instead of in pp's rejection log.
  const apiKey = process.env.PP_INTERNAL_API_KEY;
  if (!apiKey) {
    logger.error('PP_INTERNAL_API_KEY is not configured.');
    return 500;
  }

  const url = `${baseUrl}/wabot/inbound`;
  const payload = {
    otel: opts.otel,
    message: opts.message,
    consecutive: opts.consecutive,
  };

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify(payload),
    });

    const status = response.status;

    if (status >= 200 && status < 300) {
      logger.log(`PP accepted message ${toLogId(opts.message.id, 'm')}`);
    } else if (status >= 400 && status < 500) {
      logger.error(
        `PP returned ${String(status)} for message ${toLogId(opts.message.id, 'm')}`,
      );
    } else {
      logger.error(
        `PP returned ${String(status)} for message ${toLogId(opts.message.id, 'm')}`,
      );
    }

    return status;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(
      `PP request failed for message ${toLogId(opts.message.id, 'm')}: ${detail}`,
    );
    return 500;
  }
}

// Tells pp-sketch to take a media row out of service: WhatsApp accepted it at
// send time but keeps failing to deliver it (see media-rejection.ts for the
// threshold). pp route: POST /media-meta-data/:id/delivery-rejected, reachable
// with wabot's key. Returns true when pp acknowledged (2xx).
export async function reportDeliveryRejected(opts: {
  media_metadata_id: string;
  code: number;
  failures: number;
  users: number;
  detail?: string;
}): Promise<boolean> {
  const baseUrl = process.env.PP_INTERNAL_BASE_URL;
  const apiKey = process.env.PP_INTERNAL_API_KEY;
  if (!baseUrl || !apiKey) {
    logger.error(
      'PP_INTERNAL_BASE_URL / PP_INTERNAL_API_KEY not configured — cannot report rejected media',
    );
    return false;
  }
  const url = `${baseUrl}/media-meta-data/${encodeURIComponent(opts.media_metadata_id)}/delivery-rejected`;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({
        code: opts.code,
        failures: opts.failures,
        users: opts.users,
        ...(opts.detail ? { detail: opts.detail } : {}),
      }),
    });
    if (response.status >= 200 && response.status < 300) {
      logger.warn(
        `Reported rejected media ${opts.media_metadata_id} to PP (code=${String(opts.code)} failures=${String(opts.failures)} users=${String(opts.users)})`,
      );
      return true;
    }
    logger.error(
      `PP returned ${String(response.status)} for delivery-rejected report on media ${opts.media_metadata_id}`,
    );
    return false;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    logger.error(
      `PP delivery-rejected report failed for media ${opts.media_metadata_id}: ${detail}`,
    );
    return false;
  }
}

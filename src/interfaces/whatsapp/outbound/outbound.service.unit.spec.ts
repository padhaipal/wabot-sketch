// Unit tests for the whatsapp/outbound service. All side effects (fetch,
// Redis, OTel) are mocked so the suite runs without a real Redis instance
// (the integration counterpart in outbound.service.spec.ts is gated on
// TEST_REDIS_URL and skips by default).

process.env.PHONE_NUMBER_ID ??= 'test-phone-id';
process.env.WHATSAPP_ACCESS_TOKEN ??= 'test-token';
process.env.LOG_PII_HMAC_KEY ??=
  '0000000000000000000000000000000000000000000000000000000000000000';

const mockConnEval = jest.fn();
const mockConnSet = jest.fn();
const mockConnDel = jest.fn();
jest.mock('../../redis/queues', () => ({
  connection: { eval: mockConnEval, set: mockConnSet, del: mockConnDel },
  createQueue: () => null,
  QUEUE_NAMES: {},
}));

const mockGetBaggage = jest.fn();
jest.mock('@opentelemetry/api', () => ({
  context: { active: jest.fn().mockReturnValue('active-ctx') },
  propagation: {
    getBaggage: (...a: unknown[]) => mockGetBaggage(...a),
  },
}));

const mockMetricsRecord = jest.fn();
const mockOversizeAdd = jest.fn();
jest.mock('../../../otel/metrics', () => ({
  messageE2eDuration: { record: mockMetricsRecord },
  buildE2eAttributes: (outcome: string) => ({ outcome, load_test: 'false' }),
  oversizeTextBlocked: { add: mockOversizeAdd },
  buildOversizeTextAttributes: (path: string) => ({
    path,
    load_test: 'false',
  }),
}));

import { Logger } from '@nestjs/common';
import {
  sendReadAndTypingIndicator,
  sendMessage,
  sendNotification,
  downloadMedia,
  uploadMedia,
  TEXT_BODY_MAX_CHARS,
} from './outbound.service';

const globalFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  mockGetBaggage.mockReturnValue(undefined); // default: no baggage
});

afterEach(() => {
  global.fetch = globalFetch;
});

function mockResponse(opts: {
  status: number;
  json?: unknown;
  text?: string;
  body?: NodeJS.ReadableStream | null;
  contentType?: string;
}): Response {
  return {
    status: opts.status,
    ok: opts.status >= 200 && opts.status < 300,
    json: async () => opts.json ?? {},
    text: async () => opts.text ?? '',
    body: opts.body ?? null,
    headers: {
      get: (k: string) =>
        k === 'content-type' ? (opts.contentType ?? null) : null,
    },
  } as unknown as Response;
}

// ---------------- sendReadAndTypingIndicator ---------------------------

describe('sendReadAndTypingIndicator', () => {
  it('POSTs the read+typing payload to the graph URL and returns on 2xx', async () => {
    const fetchSpy = jest.fn().mockResolvedValue(mockResponse({ status: 200 }));
    global.fetch = fetchSpy as never;
    await sendReadAndTypingIndicator('wamid.1');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://graph.facebook.com/v21.0/test-phone-id/messages',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          status: 'read',
          message_id: 'wamid.1',
          typing_indicator: { type: 'text' },
        }),
      }),
    );
  });

  it('throws when the API returns non-2xx', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 500 })) as never;
    await expect(sendReadAndTypingIndicator('wamid.1')).rejects.toThrow(
      'WhatsApp read/typing API returned 500',
    );
  });
});

// ---------------- sendMessage ------------------------------------------

describe('sendMessage — claim/inflight machinery', () => {
  const baseOpts = {
    user_id: '919999990001',
    wamid: 'wamid.1',
    media: [{ type: 'text' as const, body: 'hi' }],
  };
  const baggageEntry = {
    getEntry: jest.fn().mockReturnValue({ value: '1700000000000' }),
  };

  it('consecutive=true: skips the CLAIM_LUA round-trip and goes straight to send', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} })) as never;
    const out = await sendMessage({ ...baseOpts, consecutive: true });
    expect(mockConnEval).not.toHaveBeenCalled();
    expect(out).toEqual({ status: 200, body: { delivered: true } });
  });

  it('consecutive=false + CLAIM_LUA returns 0: returns inflight-expired without sending', async () => {
    mockConnEval.mockResolvedValue(0);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out).toEqual({
      status: 200,
      body: { delivered: false, reason: 'inflight-expired' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('consecutive=false + claim succeeds + all sends succeed: deletes consec key and returns delivered', async () => {
    mockConnEval.mockResolvedValue(25000);
    mockConnDel.mockResolvedValue(1);
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200 })) as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(mockConnDel).toHaveBeenCalledTimes(1);
    expect(out.body.delivered).toBe(true);
  });

  it('records delivery-latency metric when baggage carries wabot.msg.ts_ms', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200 })) as never;
    await sendMessage({ ...baseOpts, consecutive: true });
    expect(mockMetricsRecord).toHaveBeenCalledWith(expect.any(Number), {
      outcome: 'delivered',
      load_test: 'false',
    });
  });

  it('warns + skips metric when baggage is missing (and on Number.isNaN parse)', async () => {
    const warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200 })) as never;
    await sendMessage({ ...baseOpts, consecutive: true });
    expect(mockMetricsRecord).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(/Missing wabot\.msg\.ts_ms baggage/),
    );
    // NaN ts_ms variant
    mockGetBaggage.mockReturnValueOnce({
      getEntry: jest.fn().mockReturnValue({ value: 'not-a-number' }),
    });
    await sendMessage({ ...baseOpts, consecutive: true });
    expect(mockMetricsRecord).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe('sendMessage — WA returns 4XX', () => {
  const baseOpts = {
    user_id: '919999990001',
    wamid: 'wamid.1',
    media: [{ type: 'text' as const, body: 'hi' }],
  };

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('claimed inflight still has TTL → recreate succeeds → no fallback', async () => {
    mockConnEval.mockResolvedValue(25_000);
    mockConnSet.mockResolvedValue('OK');
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 400,
        text: JSON.stringify({ error: { code: 131_026 } }),
      }),
    ) as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out.status).toBe(400);
    expect(out.body).toEqual({ delivered: false, reason: 'whatsapp-error' });
    expect(mockConnSet).toHaveBeenCalledTimes(1); // recreate succeeded first try
  });

  it('recreate fails twice → triggers sendFallbackWithRetry', async () => {
    mockConnEval.mockResolvedValue(25_000);
    mockConnSet
      .mockRejectedValueOnce(new Error('redis-down-1'))
      .mockRejectedValueOnce(new Error('redis-down-2'));
    process.env.FALL_BACK_MESSAGE_PUBLIC_URL = 'https://cdn/fallback.mp3';
    const fetchSpy = jest
      .fn()
      // first send: 400
      .mockResolvedValueOnce(mockResponse({ status: 400, text: '{}' }))
      // fallback first attempt: succeeds
      .mockResolvedValue(mockResponse({ status: 200 }));
    global.fetch = fetchSpy as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out.status).toBe(400);
    expect(mockConnSet).toHaveBeenCalledTimes(2);
    delete process.env.FALL_BACK_MESSAGE_PUBLIC_URL;
  });

  it('TTL exhausted by WA round-trip (no remainingMs) → fallback path', async () => {
    mockConnEval.mockResolvedValue(25_000);
    // Pin Date.now so claimAtMs + elapsed > claimedTtlMs
    const original = Date.now();
    const spy = jest
      .spyOn(Date, 'now')
      .mockReturnValueOnce(original) // initial outer Date.now call
      .mockReturnValue(original + 60_000); // every subsequent call
    process.env.FALL_BACK_MESSAGE_PUBLIC_URL = 'https://cdn/fallback.mp3';
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 500, text: '{}' }))
      .mockResolvedValue(mockResponse({ status: 200 })); // fallback OK
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 400, text: '{}' }))
      .mockResolvedValue(mockResponse({ status: 200 }));
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out.body.reason).toBe('whatsapp-error');
    spy.mockRestore();
    delete process.env.FALL_BACK_MESSAGE_PUBLIC_URL;
  });

  it('safeReadErrorBody: malformed JSON falls back to sanitized text', async () => {
    mockConnEval.mockResolvedValue(25_000);
    mockConnSet.mockResolvedValue('OK');
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        mockResponse({ status: 400, text: 'not json at all' }),
      ) as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out.status).toBe(400);
  });

  it('safeReadErrorBody: text() throwing returns <body read failed>', async () => {
    mockConnEval.mockResolvedValue(25_000);
    mockConnSet.mockResolvedValue('OK');
    const badResp = {
      status: 400,
      text: jest.fn().mockRejectedValue(new Error('cannot read')),
    } as unknown as Response;
    global.fetch = jest.fn().mockResolvedValue(badResp) as never;
    const out = await sendMessage({ ...baseOpts, consecutive: false });
    expect(out.status).toBe(400);
  });
});

describe('sendMessage — payload shapes', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each<
    [{ type: string; url?: string; body?: string }, Record<string, unknown>]
  >([
    [{ type: 'text', body: 'hello' }, { text: { body: 'hello' } }],
    [
      { type: 'audio', url: 'https://cdn/a.mp3' },
      { audio: { link: 'https://cdn/a.mp3' } },
    ],
    [{ type: 'audio', url: 'media-id-123' }, { audio: { id: 'media-id-123' } }],
    [
      { type: 'video', url: 'https://cdn/v.mp4' },
      { video: { link: 'https://cdn/v.mp4' } },
    ],
    [{ type: 'image', url: 'media-img-1' }, { image: { id: 'media-img-1' } }],
  ])('builds the WA payload correctly for %p', async (item, expectedExtras) => {
    const fetchSpy = jest.fn().mockResolvedValue(mockResponse({ status: 200 }));
    global.fetch = fetchSpy as never;
    await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.1',
      consecutive: true,
      media: [item as any],
    });
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    ) as Record<string, unknown>;
    for (const [k, v] of Object.entries(expectedExtras)) {
      expect(body[k]).toEqual(v);
    }
    expect(body.to).toBe('919999990001');
    expect(body.messaging_product).toBe('whatsapp');
  });
});

// ---------------- sendNotification -------------------------------------

describe('sendNotification', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('all sends succeed → status 200, delivered:true', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200 })) as never;
    const out = await sendNotification({
      user_id: '919999990001',
      media: [
        { type: 'text', body: 'hi' },
        { type: 'text', body: 'there' },
      ],
    });
    expect(out).toEqual({ status: 200, delivered: true });
  });

  it('error_code 130429 → 429, delivered:false, error_code surfaced', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 400,
        json: { error: { code: 130429, message: 'rate limit' } },
      }),
    ) as never;
    const out = await sendNotification({
      user_id: '919999990001',
      media: [{ type: 'text', body: 'hi' }],
    });
    expect(out).toEqual({ status: 429, delivered: false, error_code: 130429 });
  });

  it('error_code 131047 → 403, delivered:false, error_code surfaced', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 400,
        json: { error: { code: 131047, message: '24h' } },
      }),
    ) as never;
    const out = await sendNotification({
      user_id: '919999990001',
      media: [{ type: 'text', body: 'hi' }],
    });
    expect(out).toEqual({ status: 403, delivered: false, error_code: 131047 });
  });

  it('other error_code → echoes status, delivered:false, error_code surfaced', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 500,
        json: { error: { code: 4, message: 'fail' } },
      }),
    ) as never;
    const out = await sendNotification({
      user_id: '919999990001',
      media: [{ type: 'text', body: 'hi' }],
    });
    expect(out).toEqual({ status: 500, delivered: false, error_code: 4 });
  });

  it('response body not JSON-parseable → still logs + returns with error_code=undefined', async () => {
    const fakeResponse = {
      status: 500,
      ok: false,
      json: jest.fn().mockRejectedValue(new Error('not json')),
      text: jest.fn(),
    } as unknown as Response;
    global.fetch = jest.fn().mockResolvedValue(fakeResponse) as never;
    const out = await sendNotification({
      user_id: '919999990001',
      media: [{ type: 'text', body: 'hi' }],
    });
    expect(out.delivered).toBe(false);
    expect(out.status).toBe(500);
  });
});

// ---------------- downloadMedia ----------------------------------------

describe('downloadMedia', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('happy path: returns stream + content_type from headers', async () => {
    const fakeBody = { foo: 'bar' };
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 200,
        body: fakeBody as unknown as NodeJS.ReadableStream,
        contentType: 'audio/mpeg',
      }),
    ) as never;
    const out = await downloadMedia('https://wa/m/1');
    expect(out.content_type).toBe('audio/mpeg');
    expect(out.stream).toBe(fakeBody);
  });

  it('defaults content_type to application/octet-stream when header is missing', async () => {
    global.fetch = jest.fn().mockResolvedValue(
      mockResponse({
        status: 200,
        body: {} as unknown as NodeJS.ReadableStream,
      }),
    ) as never;
    const out = await downloadMedia('https://wa/m/1');
    expect(out.content_type).toBe('application/octet-stream');
  });

  it('throws "Media URL returned 404" on 404', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 404 })) as never;
    await expect(downloadMedia('https://wa/m/1')).rejects.toThrow(
      'Media URL returned 404',
    );
  });

  it('throws on other non-OK status', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 500 })) as never;
    await expect(downloadMedia('https://wa/m/1')).rejects.toThrow(
      'Media download failed with 500',
    );
  });

  it('throws "Response body is null" when body is null', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, body: null })) as never;
    await expect(downloadMedia('https://wa/m/1')).rejects.toThrow(
      'Response body is null',
    );
  });
});

// ---------------- uploadMedia ------------------------------------------

describe('uploadMedia', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each<[string, string, string]>([
    ['image/jpeg', 'image', 'upload.jpg'],
    ['image/png', 'image', 'upload.png'],
    ['image/webp', 'sticker', 'upload.webp'],
    ['video/mp4', 'video', 'upload.mp4'],
    ['audio/mpeg', 'audio', 'upload.mp3'],
    ['audio/ogg', 'audio', 'upload.ogg'],
    ['application/octet-stream', 'audio', 'upload.mp3'], // fallback by media_type
    ['application/x-weird', 'image', 'upload.jpg'], // fallback by media_type
    ['application/x-weird', 'unknown', 'upload.bin'], // ultimate fallback
  ])(
    'MIME %s + media_type %s → filename %s',
    async (content_type, media_type, expectedName) => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(
          mockResponse({ status: 200, json: { id: 'wa://m/1' } }),
        );
      global.fetch = fetchSpy as never;
      const out = await uploadMedia({
        data: Buffer.from('x'),
        content_type,
        media_type,
      });
      expect(out.wa_media_url).toBe('wa://m/1');
      const form = (fetchSpy.mock.calls[0][1] as RequestInit).body as FormData;
      const file = form.get('file') as File | null;
      expect((file as unknown as { name: string }).name).toBe(expectedName);
      expect(form.get('type')).toBe(content_type);
      expect(form.get('messaging_product')).toBe('whatsapp');
    },
  );

  it('throws on 4XX with sanitized error log', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        mockResponse({ status: 422, text: 'bad payload' }),
      ) as never;
    await expect(
      uploadMedia({
        data: Buffer.from('x'),
        content_type: 'image/png',
        media_type: 'image',
      }),
    ).rejects.toThrow('Upload failed with 422');
  });

  it('throws on 5XX', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        mockResponse({ status: 503, text: 'upstream down' }),
      ) as never;
    await expect(
      uploadMedia({
        data: Buffer.from('x'),
        content_type: 'image/png',
        media_type: 'image',
      }),
    ).rejects.toThrow('Upload failed with 503');
  });
});

// ---------------- load-test phone-prefix stub --------------------------

describe('load-test phone-prefix stub', () => {
  const PREFIX = '911000';
  const STUB_USER = `${PREFIX}123456`;
  const REAL_USER = '919999990001';

  beforeEach(() => {
    process.env.LOAD_TEST_PHONE_PREFIX = PREFIX;
  });

  afterEach(() => {
    delete process.env.LOAD_TEST_PHONE_PREFIX;
  });

  describe('sendReadAndTypingIndicator', () => {
    it('short-circuits without calling fetch when userId matches the prefix', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      await sendReadAndTypingIndicator('wamid.1', STUB_USER);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('calls fetch when userId does not match the prefix', async () => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      await sendReadAndTypingIndicator('wamid.1', REAL_USER);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('calls fetch when userId is omitted (no stub gate possible)', async () => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      await sendReadAndTypingIndicator('wamid.1');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('calls fetch when LOAD_TEST_PHONE_PREFIX is unset, even for matching-looking userId', async () => {
      delete process.env.LOAD_TEST_PHONE_PREFIX;
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      await sendReadAndTypingIndicator('wamid.1', STUB_USER);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('calls fetch when LOAD_TEST_PHONE_PREFIX is empty', async () => {
      process.env.LOAD_TEST_PHONE_PREFIX = '';
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      await sendReadAndTypingIndicator('wamid.1', STUB_USER);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('sendMessage (consecutive=true)', () => {
    const baseOpts = {
      wamid: 'wamid.1',
      consecutive: true as const,
      media: [{ type: 'text' as const, body: 'hi' }],
    };

    it('short-circuits sendSingleItem without calling fetch when user_id matches', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await sendMessage({ ...baseOpts, user_id: STUB_USER });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out).toEqual({ status: 200, body: { delivered: true } });
    });

    it('calls fetch when user_id does not match the prefix', async () => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      const out = await sendMessage({ ...baseOpts, user_id: REAL_USER });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(out.body.delivered).toBe(true);
    });
  });

  describe('sendMessage (consecutive=false)', () => {
    it('still runs CLAIM_LUA and only short-circuits the outbound HTTPS call', async () => {
      mockConnEval.mockResolvedValue(25_000);
      mockConnDel.mockResolvedValue(1);
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await sendMessage({
        user_id: STUB_USER,
        wamid: 'wamid.1',
        consecutive: false,
        media: [{ type: 'text', body: 'hi' }],
      });
      expect(mockConnEval).toHaveBeenCalledTimes(1);
      expect(mockConnDel).toHaveBeenCalledTimes(1);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.body.delivered).toBe(true);
    });
  });

  describe('sendNotification', () => {
    it('returns delivered without calling fetch when user_id matches', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await sendNotification({
        user_id: STUB_USER,
        media: [{ type: 'text', body: 'hi' }],
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out).toEqual({ status: 200, delivered: true });
    });

    it('calls fetch when user_id does not match the prefix', async () => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      const out = await sendNotification({
        user_id: REAL_USER,
        media: [{ type: 'text', body: 'hi' }],
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(out.delivered).toBe(true);
    });
  });

  // sendFallbackRaw is reached when sendMessage hits a 4XX and the
  // inflight-key recreate succeeds — `else if` path inside sendMessage's
  // 4xx branch — but the simpler trigger is "recreate fails twice" which
  // unconditionally invokes sendFallbackWithRetry. We assert the stub
  // short-circuits both fallback attempts so no Meta call is made.
  describe('sendMessage — fallback path (sendFallbackRaw)', () => {
    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      process.env.FALL_BACK_MESSAGE_PUBLIC_URL = 'https://cdn/fallback.mp3';
    });
    afterEach(() => {
      jest.restoreAllMocks();
      delete process.env.FALL_BACK_MESSAGE_PUBLIC_URL;
    });

    it('STUB user_id: fallback short-circuits — no Meta fetch even after recreate fails twice', async () => {
      mockConnEval.mockResolvedValue(25_000);
      mockConnSet
        .mockRejectedValueOnce(new Error('redis-down-1'))
        .mockRejectedValueOnce(new Error('redis-down-2'));
      // First fetch is the (stubbed) sendSingleItem — returns 400 to push the
      // flow into the fallback branch. The stub also short-circuits
      // sendSingleItem so this fetch is not actually called; we still install
      // the spy to verify zero invocations.
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await sendMessage({
        user_id: STUB_USER,
        wamid: 'wamid.1',
        consecutive: false,
        media: [{ type: 'text', body: 'hi' }],
      });
      // sendSingleItem stub → 200 OK → no fallback path entered; assert zero
      // network traffic regardless.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.body.delivered).toBe(true);
    });

    it('REAL user_id with same redis failure pattern: fallback IS called via fetch', async () => {
      mockConnEval.mockResolvedValue(25_000);
      mockConnSet
        .mockRejectedValueOnce(new Error('redis-down-1'))
        .mockRejectedValueOnce(new Error('redis-down-2'));
      const fetchSpy = jest
        .fn()
        // primary send returns 400 → fallback path
        .mockResolvedValueOnce(mockResponse({ status: 400, text: '{}' }))
        // fallback succeeds
        .mockResolvedValue(mockResponse({ status: 200 }));
      global.fetch = fetchSpy as never;
      await sendMessage({
        user_id: REAL_USER,
        wamid: 'wamid.1',
        consecutive: false,
        media: [{ type: 'text', body: 'hi' }],
      });
      // 1 primary send + at least 1 fallback fetch
      expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });

  // downloadMedia and uploadMedia accept an optional explicit user id
  // (prefix gate, same predicate as the send paths); the
  // `padhaipal.load_test` baggage entry remains a transitional fallback for
  // callers that don't pass it yet. The pp/inbound controller wraps both
  // calls in `context.with(ctxWithBaggage, …)` so the baggage is available.
  describe('downloadMedia', () => {
    const baggageLoadTestTrue = {
      getEntry: (k: string) =>
        k === 'padhaipal.load_test' ? { value: 'true' } : undefined,
    };
    const baggageLoadTestFalse = {
      getEntry: (k: string) =>
        k === 'padhaipal.load_test' ? { value: 'false' } : undefined,
    };

    it('returns the stub stream + octet-stream content-type when baggage load_test=true; no fetch', async () => {
      mockGetBaggage.mockReturnValue(baggageLoadTestTrue);
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await downloadMedia('https://wa/m/load-test');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.content_type).toBe('application/octet-stream');
      expect(out.stream).toBeDefined();
    });

    it('calls fetch normally when baggage load_test="false"', async () => {
      mockGetBaggage.mockReturnValue(baggageLoadTestFalse);
      const fetchSpy = jest.fn().mockResolvedValue(
        mockResponse({
          status: 200,
          contentType: 'audio/ogg',
          body: Buffer.alloc(0) as unknown as NodeJS.ReadableStream,
        }),
      );
      global.fetch = fetchSpy as never;
      await downloadMedia('https://wa/m/real');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('calls fetch normally when no baggage is active at all', async () => {
      mockGetBaggage.mockReturnValue(undefined);
      const fetchSpy = jest.fn().mockResolvedValue(
        mockResponse({
          status: 200,
          contentType: 'audio/ogg',
          body: Buffer.alloc(0) as unknown as NodeJS.ReadableStream,
        }),
      );
      global.fetch = fetchSpy as never;
      await downloadMedia('https://wa/m/real');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('uploadMedia', () => {
    const baggageLoadTestTrue = {
      getEntry: (k: string) =>
        k === 'padhaipal.load_test' ? { value: 'true' } : undefined,
    };
    const baggageLoadTestFalse = {
      getEntry: (k: string) =>
        k === 'padhaipal.load_test' ? { value: 'false' } : undefined,
    };

    it('returns a synthetic stub.load-test.invalid URL when baggage load_test=true; no fetch', async () => {
      mockGetBaggage.mockReturnValue(baggageLoadTestTrue);
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await uploadMedia({
        data: Buffer.from([1, 2, 3]),
        content_type: 'audio/mpeg',
        media_type: 'audio',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.wa_media_url).toMatch(
        /^https:\/\/stub\.load-test\.invalid\/media\//,
      );
    });

    it('calls fetch normally when baggage load_test="false"', async () => {
      mockGetBaggage.mockReturnValue(baggageLoadTestFalse);
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200, json: { id: 'm1' } }));
      global.fetch = fetchSpy as never;
      await uploadMedia({
        data: Buffer.from([1, 2, 3]),
        content_type: 'audio/mpeg',
        media_type: 'audio',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('calls fetch normally when no baggage is active at all', async () => {
      mockGetBaggage.mockReturnValue(undefined);
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200, json: { id: 'm1' } }));
      global.fetch = fetchSpy as never;
      await uploadMedia({
        data: Buffer.from([1, 2, 3]),
        content_type: 'audio/mpeg',
        media_type: 'audio',
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  // Explicit-user-id prefix gate on the media endpoints — pp-sketch passes
  // the owning user's external id for user-scoped media (report-card
  // preloads carry no baggage). No baggage is active in any of these cases.
  describe('downloadMedia (explicit user id)', () => {
    it('short-circuits to the stub when userExternalId matches the prefix', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await downloadMedia('https://wa/m/1', STUB_USER);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.content_type).toBe('application/octet-stream');
      expect(out.stream).toBeDefined();
    });

    it('calls fetch when userExternalId does not match the prefix', async () => {
      const fetchSpy = jest.fn().mockResolvedValue(
        mockResponse({
          status: 200,
          contentType: 'audio/ogg',
          body: Buffer.alloc(0) as unknown as NodeJS.ReadableStream,
        }),
      );
      global.fetch = fetchSpy as never;
      await downloadMedia('https://wa/m/1', REAL_USER);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('uploadMedia (explicit user id)', () => {
    it('returns a stub URL without fetch when user_external_id matches the prefix', async () => {
      const fetchSpy = jest.fn();
      global.fetch = fetchSpy as never;
      const out = await uploadMedia({
        data: Buffer.from([1, 2, 3]),
        content_type: 'image/png',
        media_type: 'image',
        user_external_id: STUB_USER,
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(out.wa_media_url).toMatch(
        /^https:\/\/stub\.load-test\.invalid\/media\//,
      );
    });

    it('calls fetch when user_external_id does not match the prefix', async () => {
      const fetchSpy = jest
        .fn()
        .mockResolvedValue(mockResponse({ status: 200, json: { id: 'm1' } }));
      global.fetch = fetchSpy as never;
      await uploadMedia({
        data: Buffer.from([1, 2, 3]),
        content_type: 'image/png',
        media_type: 'image',
        user_external_id: REAL_USER,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });
});

// ---------------- oversize text cap -------------------------------------

describe('oversize text body cap', () => {
  const baggageEntry = {
    getEntry: jest.fn().mockReturnValue({ value: '1700000000000' }),
  };

  function textItem(chars: number) {
    return { type: 'text' as const, body: 'x'.repeat(chars) };
  }

  it('exports the WhatsApp limit as the cap', () => {
    expect(TEXT_BODY_MAX_CHARS).toBe(4096);
  });

  it('sendMessage: a body at exactly the cap is sent', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    const fetchSpy = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} }));
    global.fetch = fetchSpy as never;
    const out = await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.cap',
      consecutive: true,
      media: [textItem(TEXT_BODY_MAX_CHARS)],
    });
    expect(out.body.delivered).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockOversizeAdd).not.toHaveBeenCalled();
  });

  it('sendMessage: an oversize body is blocked — logged, counted, not sent — while the rest of the bundle still goes out', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchSpy = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} }));
    global.fetch = fetchSpy as never;

    const out = await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.cap',
      consecutive: true,
      media: [
        { type: 'audio' as const, url: 'https://cdn.example/a.mp3' },
        textItem(TEXT_BODY_MAX_CHARS + 1),
      ],
    });

    expect(out.body.delivered).toBe(true);
    // Only the audio item reached WhatsApp.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].body).toContain('audio');
    // Observability: counter with path attribute + ERROR log with the details.
    expect(mockOversizeAdd).toHaveBeenCalledWith(1, {
      path: 'sendMessage',
      load_test: 'false',
    });
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('4097 chars > 4096 cap'),
    );
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('media[1] of 2'),
    );
    errorSpy.mockRestore();
  });

  it('sendNotification: an oversize body is blocked with the sendNotification path attribute', async () => {
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchSpy = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} }));
    global.fetch = fetchSpy as never;

    const out = await sendNotification({
      user_id: '919999990001',
      media: [
        textItem(TEXT_BODY_MAX_CHARS + 100),
        { type: 'video' as const, url: 'https://cdn.example/v.mp4' },
      ],
    });

    expect(out.delivered).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][1].body).toContain('video');
    expect(mockOversizeAdd).toHaveBeenCalledWith(1, {
      path: 'sendNotification',
      load_test: 'false',
    });
    errorSpy.mockRestore();
  });

  it('sendMessage: an ALL-oversize bundle returns oversize-text-blocked WITHOUT consuming the inflight claim', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;

    const out = await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.cap',
      consecutive: false,
      media: [textItem(TEXT_BODY_MAX_CHARS + 1)],
    });

    expect(out).toEqual({
      status: 200,
      body: { delivered: false, reason: 'oversize-text-blocked' },
    });
    // Nothing sent, claim untouched (timeout fallback can still fire),
    // consec key untouched.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mockConnEval).not.toHaveBeenCalled();
    expect(mockConnDel).not.toHaveBeenCalled();
    expect(mockOversizeAdd).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('sendNotification: an ALL-oversize bundle returns delivered=false without any WhatsApp call', async () => {
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const fetchSpy = jest.fn();
    global.fetch = fetchSpy as never;

    const out = await sendNotification({
      user_id: '919999990001',
      media: [textItem(TEXT_BODY_MAX_CHARS + 1)],
    });

    expect(out).toEqual({ status: 200, delivered: false });
    expect(fetchSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('counts Unicode code points, not UTF-16 units (emoji-heavy body under the cap sends)', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    const fetchSpy = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} }));
    global.fetch = fetchSpy as never;
    // 2100 astral code points = 4200 UTF-16 units — must NOT be blocked.
    const out = await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.cap',
      consecutive: true,
      media: [{ type: 'text' as const, body: '\u{1F600}'.repeat(2100) }],
    });
    expect(out.body.delivered).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockOversizeAdd).not.toHaveBeenCalled();
  });

  it('non-text items are never length-checked', async () => {
    mockGetBaggage.mockReturnValue(baggageEntry);
    const fetchSpy = jest
      .fn()
      .mockResolvedValue(mockResponse({ status: 200, json: {} }));
    global.fetch = fetchSpy as never;
    await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.cap',
      consecutive: true,
      media: [
        {
          type: 'video' as const,
          url: `https://cdn.example/${'v'.repeat(5000)}.mp4`,
        },
      ],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mockOversizeAdd).not.toHaveBeenCalled();
  });
});

// ---------------- flow messages (2026-07) --------------------------------

describe('sendMessage — flow payload shape', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const flowItem = {
    type: 'flow' as const,
    flow: {
      flow_id: 'flow-asset-9',
      body: 'सवाल का जवाब दो',
      cta: 'जवाब दें',
      screen: 'COMPREHENSION',
      data: {
        question_text: 'कहानी में कौन था?',
        options: [
          { id: 'opt-1', title: 'A', description: 'पहला उत्तर' },
          { id: 'opt-2', title: 'B', description: 'दूसरा उत्तर' },
        ],
      },
    },
  };

  async function sentBody(item: unknown): Promise<Record<string, unknown>> {
    const fetchSpy = jest.fn().mockResolvedValue(mockResponse({ status: 200 }));
    global.fetch = fetchSpy as never;
    await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.1',
      consecutive: true,
      media: [item as any],
    });
    return JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    ) as Record<string, unknown>;
  }

  it('rides the interactive envelope with navigate + published flow id', async () => {
    const body = await sentBody(flowItem);
    expect(body.type).toBe('interactive'); // item type ≠ wire type — the one exception
    const interactive = body.interactive as {
      type: string;
      body: { text: string };
      action: {
        name: string;
        parameters: {
          flow_message_version: string;
          flow_id: string;
          flow_cta: string;
          flow_action: string;
          flow_action_payload: { screen: string; data: unknown };
        };
      };
    };
    expect(interactive.type).toBe('flow');
    expect(interactive.body.text).toBe('सवाल का जवाब दो');
    expect(interactive.action.name).toBe('flow');
    expect(interactive.action.parameters.flow_message_version).toBe('3');
    expect(interactive.action.parameters.flow_id).toBe('flow-asset-9');
    expect(interactive.action.parameters.flow_cta).toBe('जवाब दें');
    expect(interactive.action.parameters.flow_action).toBe('navigate');
    expect(interactive.action.parameters.flow_action_payload.screen).toBe(
      'COMPREHENSION',
    );
    expect(interactive.action.parameters.flow_action_payload.data).toEqual(
      flowItem.flow.data,
    );
  });

  it('passes passage_text through for the passage variant (capped at 4096) and omits the key otherwise', async () => {
    const body = await sentBody(flowItem);
    const data = (body.interactive as any).action.parameters.flow_action_payload
      .data;
    expect('passage_text' in data).toBe(false);

    const withPassage = {
      ...flowItem,
      flow: {
        ...flowItem.flow,
        data: { ...flowItem.flow.data, passage_text: 'प'.repeat(5000) },
      },
    };
    const body2 = await sentBody(withPassage);
    const data2 = (body2.interactive as any).action.parameters
      .flow_action_payload.data;
    expect(data2.passage_text.length).toBe(4096);
    expect(data2.question_text).toBe('कहानी में कौन था?');
  });

  it('truncates over-limit strings to the Meta component caps at send time', async () => {
    const oversize = {
      ...flowItem,
      flow: {
        ...flowItem.flow,
        cta: 'x'.repeat(60),
        data: {
          question_text: 'क'.repeat(5000),
          options: [
            {
              id: 'opt-1',
              title: 'T'.repeat(40),
              description: 'द'.repeat(400),
            },
            { id: 'opt-2', title: 'B', description: 'ठीक' },
          ],
        },
      },
    };
    const body = await sentBody(oversize);
    const parameters = (body.interactive as any).action.parameters;
    expect(parameters.flow_cta.length).toBe(30);
    const data = parameters.flow_action_payload.data;
    expect(data.question_text.length).toBe(4096);
    expect(data.options[0].title.length).toBe(30);
    expect(data.options[0].description.length).toBe(300);
  });
});

// ─── interactive list (field-device child picker) ────────────────────────────

describe('sendMessage — list payload shape', () => {
  it('sends one section with every row, omitting an absent description', async () => {
    const fetchSpy = jest.fn().mockResolvedValue(mockResponse({ status: 200 }));
    global.fetch = fetchSpy as never;
    await sendMessage({
      user_id: '919999990001',
      wamid: 'wamid.1',
      consecutive: true,
      media: [
        {
          type: 'list',
          list: {
            body: 'Who is reading?',
            button: 'Choose',
            rows: [
              { id: 'child:pick:1', title: 'Insha', description: 'Age 6' },
              { id: 'child:pick:2', title: 'Ravi' },
            ],
          },
        } as any,
      ],
    });
    const body = JSON.parse(
      (fetchSpy.mock.calls[0][1] as RequestInit).body as string,
    ) as Record<string, unknown>;
    expect(body).toEqual({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: '919999990001',
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: 'Who is reading?' },
        action: {
          button: 'Choose',
          sections: [
            {
              rows: [
                { id: 'child:pick:1', title: 'Insha', description: 'Age 6' },
                { id: 'child:pick:2', title: 'Ravi' },
              ],
            },
          ],
        },
      },
    });
  });
});

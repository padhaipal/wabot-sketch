import 'reflect-metadata';

const store = new Map<string, string>();
const sets = new Map<string, Set<string>>();
const mockSet = jest.fn(
  async (key: string, value: string, ...args: unknown[]) => {
    if (args.includes('NX') && store.has(key)) return null;
    store.set(key, value);
    return 'OK';
  },
);
const mockGet = jest.fn(async (key: string) => store.get(key) ?? null);
const mockDel = jest.fn(async (key: string) => (store.delete(key) ? 1 : 0));
function multi() {
  const ops: Array<() => unknown> = [];
  const chain = {
    sadd: (k: string, v: string) => {
      ops.push(() => {
        const s = sets.get(k) ?? new Set<string>();
        s.add(v);
        sets.set(k, s);
        return 1;
      });
      return chain;
    },
    expire: () => {
      ops.push(() => 1);
      return chain;
    },
    incr: (k: string) => {
      ops.push(() => {
        const n = Number(store.get(k) ?? 0) + 1;
        store.set(k, String(n));
        return n;
      });
      return chain;
    },
    scard: (k: string) => {
      ops.push(() => sets.get(k)?.size ?? 0);
      return chain;
    },
    exec: async () => ops.map((op) => [null, op()]),
  };
  return chain;
}
jest.mock('../../redis/queues', () => ({
  connection: {
    set: (...a: unknown[]) => mockSet(...(a as [string, string])),
    get: (k: string) => mockGet(k),
    del: (k: string) => mockDel(k),
    multi: () => multi(),
  },
}));

const mockMetricAdd = jest.fn();
jest.mock('../../../otel/metrics', () => ({
  mediaRejected: { add: (...a: unknown[]) => mockMetricAdd(...a) },
}));

jest.mock('../../../otel/pii', () => ({
  toLogId: (id: string, p = 'u') =>
    p === 'm' ? `m_hash(${id.length})` : `u_${id.slice(-4)}`,
}));

const mockReport = jest.fn();
jest.mock('../../pp/outbound/outbound.service', () => ({
  reportDeliveryRejected: (...a: unknown[]) => mockReport(...a),
}));

import { Logger } from '@nestjs/common';
import {
  handleMediaRejection,
  recordSentMedia,
  sentMediaKey,
} from './media-rejection';

const MMID = '85c82f40-e878-431f-9332-58a5db5ec400';
const image = {
  type: 'image' as const,
  url: 'wa-media-1',
  mime_type: 'image/jpeg',
  media_metadata_id: MMID,
  state_transition_id: 'ा-image-letterImage-correct',
};
const err131053 = [
  {
    code: 131053,
    title: 'Media upload error',
    error_data: { details: 'bad colour space' },
  },
];

describe('media-rejection', () => {
  let logSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    store.clear();
    sets.clear();
    jest.clearAllMocks();
    mockReport.mockResolvedValue(true);
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  async function send(wamid: string, phone: string) {
    await recordSentMedia({ wamid, user_id: phone, item: image });
  }

  it('recordSentMedia logs and stores wamid → media (hashed user, never the phone)', async () => {
    await send('wamid.A', '919999990001');
    expect(logSpy).toHaveBeenCalledWith(
      `Sent media wamid=m_hash(7) type=image mmid=${MMID} stid=ा-image-letterImage-correct wa_media=wa-media-1 user=u_0001`,
    );
    expect(JSON.parse(store.get(sentMediaKey('wamid.A'))!)).toEqual({
      type: 'image',
      wa_media: 'wa-media-1',
      mmid: MMID,
      stid: 'ा-image-letterImage-correct',
      mime: 'image/jpeg',
      user: 'u_0001',
    });
    expect(store.get(sentMediaKey('wamid.A'))).not.toContain('919999990001');
  });

  it('recordSentMedia ignores text/flow items and survives a Redis failure', async () => {
    await recordSentMedia({
      wamid: 'w',
      user_id: '91',
      item: { type: 'text', body: 'hi' },
    });
    expect(mockSet).not.toHaveBeenCalled();
    mockSet.mockRejectedValueOnce(new Error('redis down'));
    await expect(send('wamid.B', '919999990001')).resolves.toBeUndefined();
  });

  it('a 131053 failure logs the media it names and counts the metric', async () => {
    await send('wamid.A', '919999990001');
    await handleMediaRejection({ wamid: 'wamid.A', errors: err131053 });
    expect(errorSpy).toHaveBeenCalledWith(
      `Media rejected code=131053 type=image mmid=${MMID} stid=ा-image-letterImage-correct wa_media=wa-media-1 user=u_0001 wamid=m_hash(7) details="bad colour space"`,
    );
    expect(mockMetricAdd).toHaveBeenCalledWith(1, {
      code: '131053',
      media_type: 'image',
    });
  });

  it('unknown wamid still logs and counts, with mmid=unknown, and never reports', async () => {
    await handleMediaRejection({ wamid: 'wamid.X', errors: err131053 });
    expect(errorSpy.mock.calls[0][0]).toMatch(/mmid=unknown/);
    expect(mockMetricAdd).toHaveBeenCalledWith(1, {
      code: '131053',
      media_type: 'unknown',
    });
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('ignores non-media error codes', async () => {
    await handleMediaRejection({
      wamid: 'w',
      errors: [{ code: 131047, title: 'Re-engagement' }],
    });
    expect(mockMetricAdd).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('one user failing repeatedly is never enough to report', async () => {
    for (let i = 0; i < 5; i++) {
      await send(`wamid.${i}`, '919999990001');
      await handleMediaRejection({ wamid: `wamid.${i}`, errors: err131053 });
    }
    expect(mockReport).not.toHaveBeenCalled();
  });

  it('reports once when ≥ 2 users and ≥ 3 failures, then not again', async () => {
    const phones = [
      '919999990001',
      '919999990002',
      '919999990001',
      '919999990002',
    ];
    for (const [i, phone] of phones.entries()) {
      await send(`wamid.${i}`, phone);
      await handleMediaRejection({ wamid: `wamid.${i}`, errors: err131053 });
    }
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport).toHaveBeenCalledWith({
      media_metadata_id: MMID,
      code: 131053,
      failures: 3,
      users: 2,
      detail: 'bad colour space',
    });
  });

  it('retries the report on the next failure if pp did not acknowledge', async () => {
    mockReport.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const phones = [
      '919999990001',
      '919999990002',
      '919999990001',
      '919999990002',
    ];
    for (const [i, phone] of phones.entries()) {
      await send(`wamid.${i}`, phone);
      await handleMediaRejection({ wamid: `wamid.${i}`, errors: err131053 });
    }
    expect(mockReport).toHaveBeenCalledTimes(2);
  });
});

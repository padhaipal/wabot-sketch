import 'reflect-metadata';
import { validateJobData } from '../../../validation/validate-job';
import { PpMessageDto } from '../outbound/outbound.dto';
import { OutboundMediaItemDto } from './inbound.dto';

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `r${i}`, title: `Child ${i}` }));
const item = (list: unknown) => ({ type: 'list', list });
const ok = (list: unknown) =>
  validateJobData(OutboundMediaItemDto, item(list)).success;

describe('OutboundMediaItemDto — list', () => {
  const base = { body: 'Who is reading?', button: 'Choose' };

  it('accepts 1 to 10 rows and needs no url', () => {
    expect(ok({ ...base, rows: rows(1) })).toBe(true);
    expect(ok({ ...base, rows: rows(10) })).toBe(true);
  });

  it.each([
    ['no list', undefined],
    ['no rows', { ...base, rows: [] }],
    ['11 rows', { ...base, rows: rows(11) }],
    [
      'a 25-char title',
      { ...base, rows: [{ id: 'a', title: 'x'.repeat(25) }] },
    ],
    ['a 21-char button', { ...base, button: 'x'.repeat(21), rows: rows(1) }],
  ])('rejects %s', (_label, list) => {
    expect(ok(list)).toBe(false);
  });
});

describe('PpMessageDto — list_reply', () => {
  const message = (interactive: unknown) => ({
    from: '919999990001',
    id: 'wamid.1',
    timestamp: '1',
    type: 'interactive',
    interactive,
  });

  it('keeps the tapped row id', () => {
    const result = validateJobData(
      PpMessageDto,
      message({ type: 'list_reply', list_reply: { id: 'r1', title: 'Insha' } }),
    );
    expect(result.success && result.dto.interactive?.list_reply?.id).toBe('r1');
  });

  it('rejects a list_reply without an id', () => {
    expect(
      validateJobData(
        PpMessageDto,
        message({ type: 'list_reply', list_reply: {} }),
      ).success,
    ).toBe(false);
  });
});

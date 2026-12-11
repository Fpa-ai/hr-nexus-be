import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  launchStatusFor,
  parseLaunchWindow,
  resolveCampaignStatus,
} from './campaign-status';
import { CreateCampaignDto, LaunchCampaignDto, UpdateCampaignDto } from './dto/campaign.dto';

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();

describe('launchStatusFor', () => {
  it('A/B: future start → scheduled (tomorrow, next week)', () => {
    expect(launchStatusFor(NOW + DAY, NOW + 10 * DAY, NOW)).toBe('scheduled');
    expect(launchStatusFor(NOW + 7 * DAY, NOW + 21 * DAY, NOW)).toBe('scheduled');
  });
  it('C: start == now → ongoing', () => {
    expect(launchStatusFor(NOW, NOW + DAY, NOW)).toBe('ongoing');
  });
  it('D: past start, future end → ongoing', () => {
    expect(launchStatusFor(NOW - DAY, NOW + DAY, NOW)).toBe('ongoing');
  });
  it('E: end reached → completed (end is exclusive)', () => {
    expect(launchStatusFor(NOW - 2 * DAY, NOW - HOUR, NOW)).toBe('completed');
    expect(launchStatusFor(NOW - 2 * DAY, NOW, NOW)).toBe('completed');
  });
});

describe('resolveCampaignStatus', () => {
  const start = NOW + DAY;
  const end = NOW + 5 * DAY;

  it('F: a stored "scheduled" becomes ongoing once the start passes, then completed after the end', () => {
    expect(resolveCampaignStatus('scheduled', start, end, NOW)).toBe('scheduled');
    expect(resolveCampaignStatus('scheduled', start, end, start)).toBe('ongoing');
    expect(resolveCampaignStatus('scheduled', start, end, start + HOUR)).toBe('ongoing');
    expect(resolveCampaignStatus('scheduled', start, end, end)).toBe('completed');
  });

  it('corrects a stale stored "ongoing" whose start is still in the future', () => {
    expect(resolveCampaignStatus('ongoing', start, end, NOW)).toBe('scheduled');
  });

  it.each(['draft', 'completed', 'archived'] as const)('never re-derives stored %s', (stored) => {
    expect(resolveCampaignStatus(stored, NOW - DAY, NOW + DAY, NOW)).toBe(stored);
    expect(resolveCampaignStatus(stored, NOW + DAY, NOW + 2 * DAY, NOW)).toBe(stored);
  });

  it('keeps the stored status when the window is missing or unparseable', () => {
    expect(resolveCampaignStatus('scheduled', null, null, NOW)).toBe('scheduled');
    expect(resolveCampaignStatus('ongoing', start, null, NOW)).toBe('ongoing');
    expect(resolveCampaignStatus('scheduled', 'not a date', end, NOW)).toBe('scheduled');
    expect(resolveCampaignStatus('scheduled', new Date('x'), end, NOW)).toBe('scheduled');
  });

  it('accepts Date, ISO string and epoch inputs alike', () => {
    expect(resolveCampaignStatus('scheduled', new Date(start), iso(end), NOW)).toBe('scheduled');
    expect(resolveCampaignStatus('scheduled', iso(start), new Date(end), start)).toBe('ongoing');
  });
});

describe('parseLaunchWindow', () => {
  it('returns epoch ms for a valid window', () => {
    expect(parseLaunchWindow(iso(NOW), iso(NOW + DAY))).toEqual({ startMs: NOW, endMs: NOW + DAY });
  });
  it('G: rejects end <= start', () => {
    expect(() => parseLaunchWindow(iso(NOW), iso(NOW))).toThrow(BadRequestException);
    expect(() => parseLaunchWindow(iso(NOW), iso(NOW - HOUR))).toThrow(
      'End date/time must be after start date/time',
    );
  });
  it('rejects malformed dates', () => {
    expect(() => parseLaunchWindow('nope', iso(NOW))).toThrow('Start date/time is invalid');
    expect(() => parseLaunchWindow(iso(NOW), 'nope')).toThrow('End date/time is invalid');
  });
});

describe('campaign DTO date-time validation', () => {
  async function errorsFor(cls: new () => object, body: Record<string, unknown>) {
    const errs = await validate(plainToInstance(cls, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return errs.map((e) => e.property);
  }

  it.each([LaunchCampaignDto, UpdateCampaignDto])('%p accepts zoned ISO date-times and null', async (cls) => {
    expect(await errorsFor(cls, { startAt: '2026-11-16T09:00:00.000Z', endAt: '2026-11-30T09:00:00+05:30' })).toEqual([]);
    expect(await errorsFor(cls, { startAt: null, endAt: null })).toEqual([]);
    expect(await errorsFor(cls, {})).toEqual([]);
  });

  it.each([
    ['garbage', 'tomorrow'],
    ['date only (zone ambiguous)', '2026-11-16'],
    ['no zone (server-local ambiguity)', '2026-11-16T09:00:00'],
    ['impossible date', '2026-13-45T09:00:00Z'],
    ['empty string', ''],
    ['number', 12345],
  ])('LaunchCampaignDto rejects %s', async (_label, value) => {
    expect(await errorsFor(LaunchCampaignDto, { startAt: value })).toEqual(['startAt']);
    expect(await errorsFor(LaunchCampaignDto, { endAt: value })).toEqual(['endAt']);
  });

  it('CreateCampaignDto rejects a malformed window too', async () => {
    const base = { title: 't', type: 'independent', objective: 'o' };
    expect(await errorsFor(CreateCampaignDto, { ...base, startAt: 'bad' })).toEqual(['startAt']);
    expect(await errorsFor(CreateCampaignDto, { ...base, startAt: iso(NOW), endAt: iso(NOW + DAY) })).toEqual([]);
  });
});

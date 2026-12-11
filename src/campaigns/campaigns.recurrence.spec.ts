import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { Model, Types } from 'mongoose';
import { AiService } from '../ai/ai.service';
import { CampaignDocument, SessionDocument } from '../schemas/session.schema';
import { SessionTemplateDocument } from '../schemas/session-template.schema';
import { CampaignsService } from './campaigns.service';
import { CreateCampaignDto, UpdateCampaignDto } from './dto/campaign.dto';

const ORG_ID = new Types.ObjectId().toString();
const USER_ID = new Types.ObjectId().toString();
const ACTOR = { userId: USER_ID, orgId: ORG_ID, name: 'Tester' };
const FUTURE = '2099-06-30T18:29:59.999Z';

function leanChain<T>(value: T) {
  return { lean: jest.fn().mockResolvedValue(value) };
}

function makeService(stored: Record<string, unknown> = {}) {
  const campaignId = new Types.ObjectId();
  const campaignDoc = {
    _id: campaignId,
    orgId: new Types.ObjectId(ORG_ID),
    title: 'T',
    type: 'recurring',
    status: 'draft',
    createdBy: new Types.ObjectId(USER_ID),
    ...stored,
  };
  const campaigns = {
    create: jest.fn().mockResolvedValue({ _id: campaignId }),
    updateOne: jest.fn().mockResolvedValue({}),
    deleteOne: jest.fn().mockResolvedValue({}),
    findOne: jest.fn().mockReturnValue(leanChain(campaignDoc)),
    findOneAndUpdate: jest.fn().mockReturnValue(leanChain(campaignDoc)),
  };
  const sessions = {
    insertMany: jest.fn().mockResolvedValue([]),
    deleteMany: jest.fn().mockResolvedValue({}),
    find: jest.fn().mockImplementation(() => ({
      ...leanChain([]),
      sort: jest.fn().mockReturnValue(leanChain([])),
    })),
  };
  const service = new CampaignsService(
    campaigns as unknown as Model<CampaignDocument>,
    sessions as unknown as Model<SessionDocument>,
    { findOne: jest.fn() } as unknown as Model<SessionTemplateDocument>,
    { generateTopics: jest.fn() } as unknown as AiService,
  );
  return { service, campaigns, sessions, campaignId };
}

function dto(overrides: Partial<CreateCampaignDto> = {}): CreateCampaignDto {
  return { title: 'Pulse', type: 'recurring', objective: 'Learn things', ...overrides };
}

async function rejectsWith(p: Promise<unknown>, message: RegExp) {
  await expect(p).rejects.toBeInstanceOf(BadRequestException);
  await expect(p).rejects.toThrow(message);
}

describe('CampaignsService.create — recurrence', () => {
  it.each(['weekly', 'monthly', 'quarterly'] as const)('persists %s cadence and the end date', async (cadence) => {
    const { service, campaigns } = makeService();
    await service.create(ACTOR, dto({ cadence, recurrenceEndAt: FUTURE }));
    const stored = campaigns.create.mock.calls[0][0];
    expect(stored.cadence).toBe(cadence);
    expect(stored.recurrenceEndAt).toEqual(new Date(FUTURE));
    expect(stored.orgId.toString()).toBe(ORG_ID);
    expect(stored.type).toBe('recurring');
  });

  it('requires a cadence', async () => {
    const { service, campaigns } = makeService();
    await rejectsWith(service.create(ACTOR, dto({ recurrenceEndAt: FUTURE })), /Cadence is required/);
    await rejectsWith(
      service.create(ACTOR, dto({ cadence: null, recurrenceEndAt: FUTURE })),
      /Cadence is required/,
    );
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it('rejects a cadence outside weekly/monthly/quarterly even if the DTO layer is bypassed', async () => {
    const { service } = makeService();
    await rejectsWith(
      service.create(ACTOR, dto({ cadence: 'daily' as never, recurrenceEndAt: FUTURE })),
      /Cadence is required/,
    );
  });

  it('requires a recurrence end date', async () => {
    const { service, campaigns } = makeService();
    await rejectsWith(service.create(ACTOR, dto({ cadence: 'weekly' })), /end date is required/);
    await rejectsWith(
      service.create(ACTOR, dto({ cadence: 'weekly', recurrenceEndAt: null })),
      /end date is required/,
    );
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it('rejects an end date in the past', async () => {
    const { service, campaigns } = makeService();
    await rejectsWith(
      service.create(ACTOR, dto({ cadence: 'weekly', recurrenceEndAt: '2020-01-01T00:00:00.000Z' })),
      /in the future/,
    );
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it('rejects an end date that is not a real date', async () => {
    const { service } = makeService();
    await rejectsWith(
      service.create(ACTOR, dto({ cadence: 'weekly', recurrenceEndAt: 'not-a-date' })),
      /invalid/,
    );
  });

  it('rejects an end date on or before the planned start', async () => {
    const { service, campaigns } = makeService();
    await rejectsWith(
      service.create(
        ACTOR,
        dto({
          cadence: 'monthly',
          startAt: '2098-01-01T00:00:00.000Z',
          recurrenceEndAt: '2098-01-01T00:00:00.000Z',
        }),
      ),
      /after the program start/,
    );
    await rejectsWith(
      service.create(
        ACTOR,
        dto({
          cadence: 'monthly',
          startAt: '2098-01-01T00:00:00.000Z',
          recurrenceEndAt: '2097-01-01T00:00:00.000Z',
        }),
      ),
      /after the program start/,
    );
    expect(campaigns.create).not.toHaveBeenCalled();
  });

  it('rejects an end date before the program window ends, accepts one on or after it', async () => {
    const { service, campaigns } = makeService();
    const window = { startAt: '2098-01-01T00:00:00.000Z', endAt: '2098-03-01T00:00:00.000Z' };
    await rejectsWith(
      service.create(
        ACTOR,
        dto({ cadence: 'weekly', ...window, recurrenceEndAt: '2098-02-01T00:00:00.000Z' }),
      ),
      /before the program end date/,
    );
    await service.create(
      ACTOR,
      dto({ cadence: 'weekly', ...window, recurrenceEndAt: '2098-03-01T00:00:00.000Z' }),
    );
    expect(campaigns.create).toHaveBeenCalledTimes(1);
  });

  it.each<[CreateCampaignDto['type'], Partial<CreateCampaignDto>]>([
    ['independent', { sessionTitles: ['A', 'B'] }],
    ['linked', { masterPrompt: 'brief', linkedSequence: [{ title: 'One' }] }],
  ])('%s: needs no recurrence fields and stores none even if sent', async (type, extra) => {
    const { service, campaigns } = makeService();
    await service.create(ACTOR, dto({ type, ...extra }));
    let stored = campaigns.create.mock.calls[0][0];
    expect(stored.cadence).toBeNull();
    expect(stored.recurrenceEndAt).toBeNull();
    expect(stored.recurringMode).toBeNull();

    await service.create(
      ACTOR,
      dto({ type, cadence: 'weekly', recurrenceEndAt: FUTURE, ...extra }),
    );
    stored = campaigns.create.mock.calls[1][0];
    expect(stored.cadence).toBeNull();
    expect(stored.recurrenceEndAt).toBeNull();
  });
});

describe('CampaignsService reads — records without recurrence fields', () => {
  it('returns recurrenceEndAt null for a legacy campaign and the ISO string when set', async () => {
    const legacy = makeService({ type: 'recurring', cadence: 'daily' });
    const a = await legacy.service.getOne(ORG_ID, legacy.campaignId.toString());
    expect(a.cadence).toBe('daily');
    expect(a.recurrenceEndAt).toBeNull();

    const current = makeService({
      type: 'recurring',
      cadence: 'quarterly',
      recurrenceEndAt: new Date(FUTURE),
    });
    const b = await current.service.getOne(ORG_ID, current.campaignId.toString());
    expect(b.cadence).toBe('quarterly');
    expect(b.recurrenceEndAt).toBe(FUTURE);
  });
});

describe('CampaignsService.update — recurrence', () => {
  it('updates cadence and end date on a recurring campaign', async () => {
    const { service, campaigns, campaignId } = makeService();
    await service.update(ORG_ID, campaignId.toString(), {
      cadence: 'quarterly',
      recurrenceEndAt: FUTURE,
    });
    const filter = campaigns.findOneAndUpdate.mock.calls[0][0];
    const set = campaigns.findOneAndUpdate.mock.calls[0][1].$set;
    expect(filter.orgId.toString()).toBe(ORG_ID);
    expect(set.cadence).toBe('quarterly');
    expect(set.recurrenceEndAt).toEqual(new Date(FUTURE));
  });

  it('rejects clearing either field on a recurring campaign', async () => {
    const { service, campaigns, campaignId } = makeService();
    await rejectsWith(service.update(ORG_ID, campaignId.toString(), { cadence: null }), /Cadence is required/);
    await rejectsWith(
      service.update(ORG_ID, campaignId.toString(), { recurrenceEndAt: null }),
      /end date is required/,
    );
    expect(campaigns.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('rejects a past end date and one before the stored start', async () => {
    const { service, campaignId } = makeService({ startAt: new Date('2098-01-01T00:00:00.000Z') });
    await rejectsWith(
      service.update(ORG_ID, campaignId.toString(), { recurrenceEndAt: '2020-01-01T00:00:00.000Z' }),
      /after the program start/,
    );
  });

  it('rejects moving the window past a stored recurrence end, without requiring that end to be future', async () => {
    const { service, campaignId } = makeService({
      recurrenceEndAt: new Date('2098-06-01T00:00:00.000Z'),
    });
    await rejectsWith(
      service.update(ORG_ID, campaignId.toString(), {
        startAt: '2098-01-01T00:00:00.000Z',
        endAt: '2098-09-01T00:00:00.000Z',
      }),
      /before the program end date/,
    );
  });

  it('leaves an unrelated edit alone even when the stored recurrence end has passed', async () => {
    const { service, campaigns, campaignId } = makeService({
      recurrenceEndAt: new Date('2020-01-01T00:00:00.000Z'),
    });
    await service.update(ORG_ID, campaignId.toString(), { title: 'Renamed' });
    expect(campaigns.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('refuses recurrence values on non-recurring campaigns but allows null', async () => {
    const { service, campaigns, campaignId } = makeService({ type: 'independent' });
    await rejectsWith(
      service.update(ORG_ID, campaignId.toString(), { cadence: 'weekly' }),
      /only apply to recurring/,
    );
    await rejectsWith(
      service.update(ORG_ID, campaignId.toString(), { recurrenceEndAt: FUTURE }),
      /only apply to recurring/,
    );
    await service.update(ORG_ID, campaignId.toString(), { cadence: null });
    expect(campaigns.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('DTO validation — recurrence fields', () => {
  const base = { title: 'Pulse', type: 'recurring', objective: 'Learn' };

  async function errorsFor(cls: typeof CreateCampaignDto | typeof UpdateCampaignDto, body: object) {
    const errs = await validate(plainToInstance(cls as new () => object, body));
    return errs.map((e) => e.property);
  }

  it.each(['weekly', 'monthly', 'quarterly'])('accepts cadence %s', async (cadence) => {
    expect(await errorsFor(CreateCampaignDto, { ...base, cadence, recurrenceEndAt: FUTURE })).toEqual([]);
    expect(await errorsFor(UpdateCampaignDto, { cadence })).toEqual([]);
  });

  it.each(['daily', 'hourly', 'Weekly', '', 'yearly'])('rejects cadence %p', async (cadence) => {
    expect(await errorsFor(CreateCampaignDto, { ...base, cadence, recurrenceEndAt: FUTURE })).toContain('cadence');
    expect(await errorsFor(UpdateCampaignDto, { cadence })).toContain('cadence');
  });

  it('accepts a missing or null cadence/end date at the DTO layer (the service decides per type)', async () => {
    expect(await errorsFor(CreateCampaignDto, { ...base })).toEqual([]);
    expect(await errorsFor(CreateCampaignDto, { ...base, cadence: null, recurrenceEndAt: null })).toEqual([]);
  });

  it('requires an end date to be a zoned ISO date-time', async () => {
    for (const bad of ['2099-06-30', '2099-06-30T10:00:00', 'tomorrow', 12345]) {
      expect(
        await errorsFor(CreateCampaignDto, { ...base, cadence: 'weekly', recurrenceEndAt: bad }),
      ).toContain('recurrenceEndAt');
    }
    expect(
      await errorsFor(CreateCampaignDto, {
        ...base,
        cadence: 'weekly',
        recurrenceEndAt: '2099-06-30T10:00:00+05:30',
      }),
    ).toEqual([]);
  });
});

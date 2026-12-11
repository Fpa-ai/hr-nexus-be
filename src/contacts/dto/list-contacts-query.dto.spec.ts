import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { ListContactsQueryDto } from './contact.dto';

// Same options as the global pipe in main.ts.
const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: true,
});

function parse(query: Record<string, unknown>): Promise<ListContactsQueryDto> {
  return pipe.transform(query, {
    type: 'query',
    metatype: ListContactsQueryDto,
  });
}

const ID_A = '64b0000000000000000000a1';
const ID_B = '64b0000000000000000000b2';

describe('ListContactsQueryDto', () => {
  it('accepts an empty query (defaults are applied by the service)', async () => {
    const dto = await parse({});
    expect(dto.page).toBeUndefined();
    expect(dto.limit).toBeUndefined();
  });

  it('converts page and limit query strings to numbers', async () => {
    const dto = await parse({ page: '3', limit: '50' });
    expect(dto.page).toBe(3);
    expect(dto.limit).toBe(50);
  });

  it('accepts the maximum limit', async () => {
    await expect(parse({ limit: '100' })).resolves.toMatchObject({
      limit: 100,
    });
  });

  it('trims search', async () => {
    await expect(parse({ search: '  asha  ' })).resolves.toMatchObject({
      search: 'asha',
    });
  });

  it('splits comma-separated ids', async () => {
    const dto = await parse({ ids: `${ID_A}, ${ID_B}` });
    expect(dto.ids).toEqual([ID_A, ID_B]);
  });

  it('accepts repeated ids params', async () => {
    const dto = await parse({ ids: [ID_A, ID_B] });
    expect(dto.ids).toEqual([ID_A, ID_B]);
  });

  it.each([
    ['limit above the maximum', { limit: '101' }],
    ['zero limit', { limit: '0' }],
    ['negative page', { page: '-1' }],
    ['zero page', { page: '0' }],
    ['non-numeric page', { page: 'abc' }],
    ['fractional limit', { limit: '1.5' }],
    ['search over 100 chars', { search: 'a'.repeat(101) }],
    ['search passed as an array', { search: ['a', 'b'] }],
    ['search passed as an operator object', { search: { $ne: '' } }],
    ['invalid groupId', { groupId: 'not-an-id' }],
    ['an invalid id in ids', { ids: `${ID_A},nope` }],
    ['empty ids', { ids: '' }],
    ['more than 100 ids', { ids: Array(101).fill(ID_A).join(',') }],
    ['ids passed as an operator object', { ids: { $ne: '' } }],
  ])('rejects %s', async (_label, query) => {
    await expect(parse(query)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects an orgId query param so the caller cannot pick an organisation', async () => {
    await expect(
      parse({ orgId: '64b000000000000000000002' }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

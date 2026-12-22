import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AppsUrlsReportQueryDto } from '../apps-urls-report-query.dto';

const TEAM_A = '6a1f4c1e-9d43-4b7e-9a51-0d2f8f0b1c11';
const TEAM_B = '0b6c2b8e-3f1a-4d6e-8c2a-5e7f9a1b2c33';

/** Query strings arrive as strings, or arrays for a repeated key. */
async function parse(query: Record<string, string | string[]>) {
  const dto = plainToInstance(AppsUrlsReportQueryDto, query);
  const errors = await validate(dto);
  return { dto, invalid: errors.map((error) => error.property) };
}

describe('AppsUrlsReportQueryDto', () => {
  it('accepts a range with no scope or filters', async () => {
    await expect(
      parse({ from: '2026-11-08', to: '2026-12-08' }),
    ).resolves.toMatchObject({ invalid: [] });
  });

  it('needs both days, as YYYY-MM-DD', async () => {
    await expect(parse({ to: '2026-12-08' })).resolves.toMatchObject({
      invalid: ['from'],
    });
    await expect(
      parse({ from: '08/11/2026', to: '2026-12-08' }),
    ).resolves.toMatchObject({ invalid: ['from'] });
  });

  it('takes one team as a list of one, and a repeated key as a list', async () => {
    const one = await parse({
      from: '2026-12-01',
      to: '2026-12-07',
      teamIds: TEAM_A,
    });
    expect(one.invalid).toEqual([]);
    expect(one.dto.teamIds).toEqual([TEAM_A]);

    const two = await parse({
      from: '2026-12-01',
      to: '2026-12-07',
      teamIds: [TEAM_A, TEAM_B],
    });
    expect(two.invalid).toEqual([]);
    expect(two.dto.teamIds).toEqual([TEAM_A, TEAM_B]);
  });

  it('rejects member ids that are not ids, and an unknown scope', async () => {
    await expect(
      parse({ from: '2026-12-01', to: '2026-12-07', memberIds: 'everyone' }),
    ).resolves.toMatchObject({ invalid: ['memberIds'] });
    await expect(
      parse({ from: '2026-12-01', to: '2026-12-07', scope: 'team' }),
    ).resolves.toMatchObject({ invalid: ['scope'] });
  });
});

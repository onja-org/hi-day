import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PauseTimeEntryDto } from '../pause-time-entry.dto';
import { StopTimeEntryDto } from '../stop-time-entry.dto';

/**
 * Why a Device ended an entry (idle, sleep, quit…), so an admin can read
 * it off the timesheet instead of asking the person. A desktop app drops
 * a stop the server refuses, so a reason this server does not know — from
 * a newer app, say — must never cost somebody their hours with a 400.
 */
describe('a stop reason on a stop or pause', () => {
  const options = { whitelist: true, forbidNonWhitelisted: true };

  it.each([
    ['a known reason', 'idle'],
    ['a reason this server does not know', 'something-newer'],
    ['a number', 42],
    ['null', null],
  ])('never fails validation: %s', async (_label, reason) => {
    const stop = plainToInstance(StopTimeEntryDto, { reason });
    const pause = plainToInstance(PauseTimeEntryDto, { reason });

    expect(await validate(stop, options)).toEqual([]);
    expect(await validate(pause, options)).toEqual([]);
  });
});

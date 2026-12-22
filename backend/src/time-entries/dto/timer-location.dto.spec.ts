import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { StartTimeEntryDto } from './start-time-entry.dto';
import { StopTimeEntryDto } from './stop-time-entry.dto';

/**
 * The app's ValidationPipe forbids unknown fields, and a phone drops a tap
 * the server refuses with a 400 (ADR-0025). A location of any shape must
 * therefore pass validation, or a bad GPS fix would cost somebody's hours.
 */
describe('a location on a start or stop (ADR-0042)', () => {
  const options = { whitelist: true, forbidNonWhitelisted: true };

  it.each([
    ['a usable fix', { latitude: -18.9, longitude: 47.5, accuracyMeters: 8 }],
    ['an invalid fix', { latitude: 'x', longitude: null, accuracyMeters: -1 }],
    ['a string', 'somewhere'],
    ['a number', 42],
    ['null', null],
  ])('never fails validation: %s', async (_label, location) => {
    const start = plainToInstance(StartTimeEntryDto, { location });
    const stop = plainToInstance(StopTimeEntryDto, { location });

    expect(await validate(start, options)).toEqual([]);
    expect(await validate(stop, options)).toEqual([]);
  });
});

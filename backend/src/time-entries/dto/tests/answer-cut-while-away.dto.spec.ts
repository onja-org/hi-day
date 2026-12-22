import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AnswerCutWhileAwayDto } from '../answer-cut-while-away.dto';

describe('AnswerCutWhileAwayDto', () => {
  const options = { whitelist: true, forbidNonWhitelisted: true };

  async function errorsFor(body: object) {
    return validate(plainToInstance(AnswerCutWhileAwayDto, body), options);
  }

  it.each([
    ['keep', { answer: 'keep' }],
    ['discard', { answer: 'discard' }],
  ])('accepts %s', async (_label, body) => {
    expect(await errorsFor(body)).toEqual([]);
  });

  it.each([
    ['an unknown answer', { answer: 'maybe' }],
    ['no answer', {}],
    [
      'a start time, since Discard always starts from now',
      {
        answer: 'discard',
        returnedAt: '2026-11-19T06:10:00.000Z',
      },
    ],
  ])('refuses %s', async (_label, body) => {
    expect(await errorsFor(body)).not.toEqual([]);
  });
});

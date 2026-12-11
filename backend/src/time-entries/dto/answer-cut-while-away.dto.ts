import { IsIn } from 'class-validator';
import type { CutWhileAwayAnswer } from '../services/time-entries.service';

const ANSWERS: CutWhileAwayAnswer[] = ['keep', 'discard'];

/** The answer to "your timer stopped while Hi Day wasn't open" (ADR-0028). */
export class AnswerCutWhileAwayDto {
  @IsIn(ANSWERS)
  answer!: CutWhileAwayAnswer;
}

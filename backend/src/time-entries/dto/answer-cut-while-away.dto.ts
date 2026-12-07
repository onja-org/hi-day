import { IsDateString, IsIn, IsOptional } from 'class-validator';
import type { CutWhileAwayAnswer } from '../services/time-entries.service';

const ANSWERS: CutWhileAwayAnswer[] = ['keep', 'discard'];

/** The answer to "your timer stopped while Hi Day wasn't open" (ADR-0028). */
export class AnswerCutWhileAwayDto {
  @IsIn(ANSWERS)
  answer!: CutWhileAwayAnswer;

  /**
   * The `returnedAt` from the first `/current` that showed the question.
   * Discard starts again from here, so the service requires it there.
   */
  @IsOptional()
  @IsDateString()
  returnedAt?: string;
}

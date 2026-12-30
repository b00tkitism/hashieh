import { submissionBytes } from '@affine/realtime/record-submissions';
import {
  Body,
  Controller,
  Module,
  Post,
  type RawBodyRequest,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { Throttle } from '../../base';
import { CurrentUser, Public } from '../auth';
import { ExtensionCoreModule } from './index';
import { SubmissionIntake } from './record-submission-intake';

@Controller('/api/extension-submissions')
export class ExtensionSubmissionController {
  constructor(private readonly intake: SubmissionIntake) {}
  @Public()
  @Throttle('default', { limit: 60, ttl: 60000 })
  @Post()
  async receive(
    @Req() req: RawBodyRequest<Request>,
    @Res() res: Response,
    @Body() body: unknown,
    @CurrentUser() user?: CurrentUser
  ) {
    res.setHeader('Cache-Control', 'no-store');
    let accepted = false;
    if (
      req.is('application/json') &&
      req.rawBody &&
      req.rawBody.length <= submissionBytes &&
      Object.keys(req.query).length === 0
    ) {
      try {
        accepted = await this.intake.submit(body, user?.id);
      } catch {
        // A transient failure has the same response as a disabled endpoint.
        // Do not echo request bodies or configuration in errors or logs.
      }
    }
    return res.status(accepted ? 202 : 400).json({ accepted });
  }
}

@Module({
  imports: [ExtensionCoreModule],
  controllers: [ExtensionSubmissionController],
  providers: [SubmissionIntake],
})
export class ExtensionSubmissionModule {}

import { z } from 'zod';

const releaseType = z.enum(['stable', 'beta', 'canary', 'internal']);

export const buildType = releaseType.parse(
  (process.env.BUILD_TYPE || 'stable').trim().toLowerCase()
);

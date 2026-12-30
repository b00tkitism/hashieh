import { z } from 'zod';

// Operator settings and administrator allocations can only reduce the
// existing resource ceilings. Attempts had no shared daily cap previously.
export const standardQuota = {
  rows: 10000,
  rowBytes: 64 * 1024 * 1024,
  files: 512,
  fileBytes: 64 * 1024 * 1024,
  pageSize: 50,
  schedules: 32,
  jobsPerDay: 2048,
  attemptsPerDay: null,
  queriesPerDay: null,
} as const;

const amount = (max: number) => z.number().int().min(0).max(max);
const bounded = z
  .object({
    rows: amount(standardQuota.rows),
    rowBytes: amount(standardQuota.rowBytes),
    files: amount(standardQuota.files),
    fileBytes: amount(standardQuota.fileBytes),
    pageSize: amount(standardQuota.pageSize).min(1),
    schedules: amount(standardQuota.schedules),
    jobsPerDay: amount(standardQuota.jobsPerDay),
    attemptsPerDay: amount(1000000),
    queriesPerDay: amount(1000000),
  })
  .strict();
export const recordQuota = bounded.partial();
export type RecordQuota = z.infer<typeof recordQuota>;
const effective = bounded.extend({
  attemptsPerDay: bounded.shape.attemptsPerDay.nullable(),
  queriesPerDay: bounded.shape.queriesPerDay.nullable(),
});
export type EffectiveQuota = z.infer<typeof effective>;
const used = z.number().int().nonnegative().safe();
export const recordQuotaReport = z
  .object({
    limits: effective,
    usage: z
      .object({
        rows: used,
        rowBytes: used,
        files: used,
        fileBytes: used,
        schedules: used,
        jobsToday: used,
        attemptsToday: used,
        queriesToday: used,
      })
      .strict()
      .optional(),
    resetsAt: used,
  })
  .strict();
export type RecordQuotaReport = z.infer<typeof recordQuotaReport>;

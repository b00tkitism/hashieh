import { z } from 'zod';

// These are the defaults, even after upgrading an existing deployment.
// Protocol and database maxima are higher so reducing a live allocation
// never makes previously authorized content or usage unreadable.
export const standardQuota = {
  rows: 10000,
  writes: 50000,
  receipts: 50000,
  rowBytes: 64 * 1024 * 1024,
  files: 512,
  fileBytes: 64 * 1024 * 1024,
  fileSize: 2 * 1024 * 1024,
  pageSize: 50,
  schedules: 32,
  jobsPerDay: 2048,
  attemptsPerDay: null,
  queriesPerDay: null,
  scopes: 64,
  bindingsPerScope: 128,
  scopeBindings: 256,
  historyDays: 30,
} as const;
export const standardOperator = {
  ...standardQuota,
  workspaceFileBytes: 100 * 1024 ** 3,
  workspaceSchedules: 128,
  workspaceJobsPerDay: 2048,
  historyMinDays: 1,
} as const;
export const quotaMax = {
  ...standardOperator,
  rows: 500000,
  rowBytes: 4 * 1024 * 1024 * 1024,
  writes: 1000000,
  receipts: 1000000,
  files: 4096,
  fileSize: 250 * 1024 ** 2,
  fileBytes: 100 * 1024 ** 3,
  schedules: 256,
  jobsPerDay: 8192,
  attemptsPerDay: 1000000,
  queriesPerDay: 1000000,
  scopes: 512,
  bindingsPerScope: 1024,
  scopeBindings: 4096,
  workspaceSchedules: 512,
  workspaceJobsPerDay: 8192,
  historyDays: 90,
  historyMinDays: 30,
} as const;

const amount = (max: number) => z.number().int().min(0).max(max);
const bounded = z
  .object({
    rows: amount(quotaMax.rows),
    rowBytes: amount(quotaMax.rowBytes),
    writes: amount(quotaMax.writes),
    receipts: amount(quotaMax.receipts),
    files: amount(quotaMax.files),
    fileBytes: amount(quotaMax.fileBytes),
    fileSize: amount(quotaMax.fileSize),
    pageSize: amount(quotaMax.pageSize).min(1),
    schedules: amount(quotaMax.schedules),
    jobsPerDay: amount(quotaMax.jobsPerDay),
    attemptsPerDay: amount(quotaMax.attemptsPerDay),
    queriesPerDay: amount(quotaMax.queriesPerDay),
    scopes: amount(quotaMax.scopes),
    bindingsPerScope: amount(quotaMax.bindingsPerScope),
    scopeBindings: amount(quotaMax.scopeBindings),
    historyDays: amount(quotaMax.historyDays).min(1),
  })
  .strict();
export const recordQuota = bounded.partial();
export type RecordQuota = z.infer<typeof recordQuota>;
const operator = bounded.extend({
  workspaceFileBytes: amount(quotaMax.workspaceFileBytes),
  workspaceSchedules: amount(quotaMax.workspaceSchedules),
  workspaceJobsPerDay: amount(quotaMax.workspaceJobsPerDay),
  historyMinDays: amount(quotaMax.historyMinDays).min(1),
});
export const operatorSettings = operator
  .partial()
  .refine(
    q =>
      (q.historyMinDays ?? standardOperator.historyMinDays) <=
      (q.historyDays ?? standardOperator.historyDays)
  );
const effective = operator.extend({
  attemptsPerDay: bounded.shape.attemptsPerDay.nullable(),
  queriesPerDay: bounded.shape.queriesPerDay.nullable(),
  historyMaxDays: bounded.shape.historyDays,
});
export type EffectiveQuota = z.infer<typeof effective>;
const used = z.number().int().nonnegative().safe();
const usage = z
  .object({
    rows: used,
    rowBytes: used,
    writes: used,
    receipts: used,
    files: used,
    fileBytes: used,
    schedules: used,
    jobsToday: used,
    attemptsToday: used,
    queriesToday: used,
    scopes: used,
    bindingsPerScope: used,
    scopeBindings: used,
  })
  .strict();
const historySize = z.object({ events: used, bytes: used }).strict();
export const retentionReview = z
  .object({
    previousDays: bounded.shape.historyDays,
    days: bounded.shape.historyDays,
    losing: historySize.optional(),
  })
  .strict()
  .refine(value => value.previousDays > value.days);
export type RetentionReview = z.infer<typeof retentionReview>;
const historyUsage = historySize.extend({
  earliestAt: used,
  gaps: z
    .array(
      z
        .object({ before: used, reason: z.enum(['expired', 'missing']) })
        .strict()
    )
    .max(2),
  shortening: z
    .array(historySize.extend({ days: bounded.shape.historyDays }))
    .max(quotaMax.historyDays),
});
export type HistoryUsage = z.infer<typeof historyUsage>;

export const recordQuotaReport = z
  .object({
    limits: effective,
    usage: usage.optional(),
    history: historyUsage.optional(),
    resetsAt: used,
  })
  .strict();
export type RecordQuotaReport = z.infer<typeof recordQuotaReport>;

// A pre-capacity client sends an empty spec and validates strict replies.
// Only return the previous shape if its counters still tell the truth.
export const legacyQuotaReport = z.object({
  limits: effective
    .pick({
      rows: true,
      rowBytes: true,
      files: true,
      fileBytes: true,
      pageSize: true,
      schedules: true,
      jobsPerDay: true,
      attemptsPerDay: true,
      queriesPerDay: true,
    })
    .extend({
      rows: amount(standardQuota.rows),
      files: amount(standardQuota.files),
      fileBytes: amount(standardQuota.fileBytes),
      rowBytes: amount(standardQuota.rowBytes),
      schedules: amount(standardQuota.schedules),
      jobsPerDay: amount(standardQuota.jobsPerDay),
    })
    .strip(),
  usage: usage
    .omit({
      scopes: true,
      bindingsPerScope: true,
      scopeBindings: true,
      writes: true,
      receipts: true,
    })
    .strip()
    .optional(),
  resetsAt: used,
});

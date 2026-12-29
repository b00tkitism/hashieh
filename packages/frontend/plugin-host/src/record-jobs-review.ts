import { I18n } from '@affine/i18n';
import type {
  JobChange,
  JobDraft,
  JobRecipient,
} from '@affine/realtime/record-jobs';

import { plainText } from './ai-schema';
import { literal } from './record-bulk-review';
import type { DecisionField } from './ui';

export type JobProposal = {
  kind: 'record-job';
  type: string;
  change: JobChange;
  draft?: JobDraft;
  targets: JobRecipient[];
};

export function jobQuestion({ change }: JobProposal) {
  const label = {
    schedule: I18n['com.affine.plugins.confirm.job-schedule'](),
    pause: I18n['com.affine.plugins.confirm.job-pause'](),
    resume: I18n['com.affine.plugins.confirm.job-resume'](),
    cancel: I18n['com.affine.plugins.confirm.job-cancel'](),
    cancelRun: I18n['com.affine.plugins.confirm.job-cancel-run'](),
    retry: I18n['com.affine.plugins.confirm.job-retry'](),
  }[change.kind];
  return {
    title: I18n['com.affine.plugins.confirm.job-title'](),
    confirmLabel: label,
    message: I18n['com.affine.plugins.confirm.job-detail'](),
  };
}

export function jobFields({ type, change, draft, targets }: JobProposal) {
  const rows: DecisionField[] = [
    {
      label: I18n['com.affine.plugins.confirm.job-target'](),
      value: type,
      id: change.id,
    },
  ];
  const add = (label: string, value: string, id?: string) =>
    rows.push({ label, value, id });
  if ('job' in change)
    add(I18n['com.affine.plugins.confirm.job-run'](), change.job);
  if (!draft) return rows;
  const time = new Intl.DateTimeFormat(undefined, {
    timeZone: draft.timeZone,
    dateStyle: 'medium',
    timeStyle: 'long',
  });
  const format = (at: number) => time.format(at);
  add(I18n['com.affine.plugins.confirm.job-zone'](), draft.timeZone);
  add(
    I18n['com.affine.plugins.confirm.job-start'](),
    format(draft.startAt),
    new Date(draft.startAt).toISOString()
  );
  add(
    I18n['com.affine.plugins.confirm.job-expiry'](),
    format(draft.expiresAt),
    new Date(draft.expiresAt).toISOString()
  );
  const { repeat } = draft;
  if (repeat && repeat !== 'daily')
    add(
      I18n['com.affine.plugins.confirm.job-minutes'](),
      String(repeat.minutes)
    );
  else
    add(
      I18n['com.affine.plugins.confirm.job-repeat'](),
      repeat
        ? I18n['com.affine.plugins.confirm.job-daily']()
        : I18n['com.affine.plugins.confirm.job-once']()
    );
  add(
    I18n['com.affine.plugins.confirm.job-missed'](),
    draft.missed === 'skip'
      ? I18n['com.affine.plugins.confirm.job-skip']()
      : I18n['com.affine.plugins.confirm.job-latest']()
  );
  add(
    I18n['com.affine.plugins.confirm.job-attempts'](),
    String(draft.attempts)
  );
  const labels = {
    lookup: I18n['com.affine.plugins.confirm.job-lookup'](),
    update: I18n['com.affine.plugins.confirm.job-update'](),
    create: I18n['com.affine.plugins.confirm.job-create'](),
    notify: I18n['com.affine.plugins.confirm.job-notify'](),
    request: I18n['com.affine.plugins.confirm.job-request'](),
  };
  const from = I18n['com.affine.plugins.confirm.job-from']();
  for (const [index, step] of draft.steps.entries()) {
    const heading = String(index + 1) + ' · ' + labels[step.kind];
    if (step.kind === 'lookup') {
      add(heading, step.fields.join(', '), step.id);
      for (const check of step.when ?? [])
        add(
          I18n['com.affine.plugins.confirm.job-condition'](),
          check.field + ' = ' + literal(check.equals)
        );
    } else if (step.kind === 'create' || step.kind === 'update') {
      add(
        heading,
        step.kind === 'create' ? type : step.id,
        step.kind === 'update' ? step.version : undefined
      );
      for (const [field, value] of Object.entries(step.values))
        add(field, literal(value));
      for (const map of step.map ?? [])
        add(map.into, from + ' ' + String(map.from + 1) + ' · ' + map.field);
    } else {
      add(heading, from + ' ' + String(step.from + 1));
      if (step.kind === 'request') {
        const target = targets.find(t => t.connection === step.connection);
        if (!target) throw new Error('Missing reviewed destination');
        add(
          I18n['com.affine.plugins.confirm.connection-service'](),
          plainText(target.service, 256),
          step.connection
        );
        add(
          I18n['com.affine.plugins.confirm.connection-account'](),
          plainText(target.account, 512)
        );
        add(
          I18n['com.affine.plugins.confirm.connection-origin'](),
          target.origin
        );
        add(
          I18n['com.affine.plugins.confirm.job-fields'](),
          step.fields.join(', ')
        );
      }
    }
  }
  return rows;
}

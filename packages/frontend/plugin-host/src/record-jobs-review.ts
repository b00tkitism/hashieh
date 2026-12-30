import { I18n } from '@affine/i18n';
import type {
  ChainReview,
  JobChange,
  JobCondition,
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
  downstream?: ChainReview[];
};

function showCondition(node: JobCondition): string {
  if ('not' in node)
    return (
      I18n['com.affine.plugins.confirm.job-not']() +
      ' (' +
      showCondition(node.not) +
      ')'
    );
  if ('all' in node || 'any' in node) {
    const title =
      'all' in node
        ? I18n['com.affine.plugins.confirm.job-all']()
        : I18n['com.affine.plugins.confirm.job-any']();
    return (
      title +
      ' (' +
      ('all' in node ? node.all : node.any).map(showCondition).join(', ') +
      ')'
    );
  }
  const op = { eq: '=', ne: '≠', lt: '<', lte: '≤', gt: '>', gte: '≥' }[
    node.test
  ];
  const from =
    node.from === 'event'
      ? I18n['com.affine.plugins.confirm.job-event']()
      : String(node.from + 1);
  return from + ' · ' + node.field + ' ' + op + ' ' + literal(node.value);
}
export function jobQuestion({ change, draft }: JobProposal) {
  const label = {
    schedule: I18n['com.affine.plugins.confirm.job-schedule'](),
    pause: I18n['com.affine.plugins.confirm.job-pause'](),
    resume: I18n['com.affine.plugins.confirm.job-resume'](),
    cancel: I18n['com.affine.plugins.confirm.job-cancel'](),
    cancelRun: I18n['com.affine.plugins.confirm.job-cancel-run'](),
    cancelChain: I18n['com.affine.plugins.confirm.job-cancel-chain'](),
    retry: I18n['com.affine.plugins.confirm.job-retry'](),
    replay: I18n['com.affine.plugins.confirm.job-replay'](),
  }[change.kind];
  return {
    title: I18n['com.affine.plugins.confirm.job-title'](),
    confirmLabel:
      draft?.batch && change.kind === 'schedule'
        ? I18n['com.affine.plugins.confirm.job-batch']()
        : label,
    message: draft?.batch
      ? I18n['com.affine.plugins.confirm.job-batch-detail']()
      : draft?.trigger
        ? I18n['com.affine.plugins.confirm.job-event-detail']()
        : I18n['com.affine.plugins.confirm.job-detail'](),
  };
}

export function jobFields({
  type,
  change,
  draft,
  targets,
  downstream,
}: JobProposal) {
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
  const locale = typeof I18n.language === 'string' ? I18n.language : undefined;
  const time = new Intl.DateTimeFormat(locale, {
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
  const { repeat, trigger, condition, batch } = draft;
  const weekdays = new Intl.DateTimeFormat(locale, {
    weekday: 'long',
    timeZone: 'UTC',
  });
  const weekday = (n: number) => weekdays.format(Date.UTC(2024, 0, n));
  if (trigger) {
    if (trigger.chainOnly)
      add(I18n['com.affine.plugins.confirm.job-chain-only'](), change.id);
    for (const link of downstream ?? []) {
      add(
        I18n['com.affine.plugins.confirm.job-chain-destination'](),
        link.steps.join(' · '),
        link.id + ' · ' + link.revision
      );
      if (link.requires.length)
        add(
          I18n['com.affine.plugins.confirm.job-chain-grants'](),
          link.requires.join(' · ')
        );
    }
    const labels = {
      create: I18n['com.affine.plugins.confirm.job-create'](),
      update: I18n['com.affine.plugins.confirm.job-update'](),
      delete: I18n['com.affine.plugins.confirm.job-delete'](),
    };
    add(
      I18n['com.affine.plugins.confirm.job-events'](),
      trigger.actions.map(k => labels[k]).join(', ')
    );
    add(I18n['com.affine.plugins.confirm.job-mode'](), type, trigger.record);
    add(
      I18n['com.affine.plugins.confirm.job-fields'](),
      trigger.fields.join(', ')
    );
    add(
      I18n['com.affine.plugins.confirm.job-delay'](),
      String(trigger.delayMinutes ?? 0)
    );
    if (change.kind === 'replay')
      add(
        I18n['com.affine.plugins.confirm.job-replay-after'](),
        change.after ?? I18n['com.affine.plugins.confirm.job-retained']()
      );
  } else if (repeat && repeat !== 'daily') {
    if ('minutes' in repeat)
      add(
        I18n['com.affine.plugins.confirm.job-minutes'](),
        String(repeat.minutes)
      );
    else if ('days' in repeat)
      add(I18n['com.affine.plugins.confirm.job-days'](), String(repeat.days));
    else if ('weekdays' in repeat)
      add(
        I18n['com.affine.plugins.confirm.job-weekdays'](),
        repeat.weekdays.map(weekday).join(', ')
      );
    else {
      add(
        I18n['com.affine.plugins.confirm.job-months'](),
        String(repeat.months)
      );
      if ('day' in repeat)
        add(
          I18n['com.affine.plugins.confirm.job-month-day'](),
          String(repeat.day)
        );
      else
        add(
          I18n['com.affine.plugins.confirm.job-ordinal'](),
          String(repeat.ordinal) + ' · ' + weekday(repeat.weekday)
        );
    }
  } else
    add(
      I18n['com.affine.plugins.confirm.job-repeat'](),
      repeat
        ? I18n['com.affine.plugins.confirm.job-daily']()
        : I18n['com.affine.plugins.confirm.job-once']()
    );
  if (!trigger)
    add(
      I18n['com.affine.plugins.confirm.job-missed'](),
      draft.missed === 'skip'
        ? I18n['com.affine.plugins.confirm.job-skip']()
        : I18n['com.affine.plugins.confirm.job-latest']()
    );
  if (condition)
    add(
      I18n['com.affine.plugins.confirm.job-condition'](),
      showCondition(condition)
    );
  add(
    I18n['com.affine.plugins.confirm.job-attempts'](),
    String(draft.attempts)
  );
  const labels = {
    lookup: I18n['com.affine.plugins.confirm.job-lookup'](),
    update: I18n['com.affine.plugins.confirm.job-update'](),
    updateEvent: I18n['com.affine.plugins.confirm.job-update'](),
    create: I18n['com.affine.plugins.confirm.job-create'](),
    notify: I18n['com.affine.plugins.confirm.job-notify'](),
    request: I18n['com.affine.plugins.confirm.job-request'](),
  };
  if (batch) {
    add(I18n['com.affine.plugins.confirm.job-chunk'](), String(batch.size));
    for (const [index, item] of batch.changes.entries()) {
      add(
        String(index + 1) + ' · ' + labels[item.action],
        item.id,
        item.action === 'update' ? item.version : undefined
      );
      add(I18n['com.affine.plugins.isolated.after'](), literal(item.values));
    }
  }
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
    } else if (
      step.kind === 'create' ||
      step.kind === 'update' ||
      step.kind === 'updateEvent'
    ) {
      add(
        heading,
        step.kind === 'create'
          ? type
          : step.kind === 'updateEvent'
            ? I18n['com.affine.plugins.confirm.job-event']()
            : step.id,
        step.kind === 'update' ? step.version : undefined
      );
      for (const [field, value] of Object.entries(step.values))
        add(field, literal(value));
      for (const map of step.map ?? [])
        add(
          map.into,
          (map.from === 'event'
            ? I18n['com.affine.plugins.confirm.job-event']()
            : from + ' ' + String(map.from + 1)) +
            ' · ' +
            map.field
        );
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
        if (target.recordScope)
          add(
            I18n['com.affine.plugins.confirm.record-scope'](),
            target.recordScope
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

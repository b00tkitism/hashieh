import { I18n } from '@affine/i18n';

import { currentLanguage } from './i18n';
import type { RecordPolicyProposal } from './record-enrollment';
import type { DecisionField } from './ui';

export function recordPolicyFields(proposal: RecordPolicyProposal) {
  if ('scopeUpdate' in proposal) {
    const { scopeUpdate, preview, packageVersion, packageDigest } = proposal;
    const fields: DecisionField[] = [
      {
        label: I18n['com.affine.plugins.confirm.record-scope'](),
        value: [scopeUpdate.scope, preview.grant].filter(Boolean).join(' · '),
        id: [packageVersion, packageDigest, scopeUpdate.expected].join(' · '),
      },
      {
        label: I18n['com.affine.plugins.confirm.record-before'](),
        value: JSON.stringify(preview.previous),
      },
      {
        label: I18n['com.affine.plugins.confirm.record-after'](),
        value: JSON.stringify(scopeUpdate.change),
      },
    ];
    return fields;
  }
  const { previous, proposed, retention } = proposal;
  const fields: DecisionField[] = [];
  if (retention) {
    fields.push({
      label: I18n['com.affine.plugins.confirm.record-retention'](),
      value: retention.previousDays + ' → ' + retention.days,
    });
    if (retention.losing)
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-retention-impact'](),
        value: retention.losing.events + ' · ' + retention.losing.bytes,
      });
  }
  const describe = (label: string, data: typeof proposed | null) => {
    if (!data) {
      fields.push({
        label,
        value: I18n['com.affine.plugins.confirm.record-none'](),
      });
      return;
    }
    const { policy } = data;
    fields.push({
      label,
      value: policy.enabled
        ? I18n['com.affine.plugins.confirm.record-enabled']()
        : I18n['com.affine.plugins.confirm.record-disabled'](),
      id: data.packageVersion + ' · ' + data.packageDigest,
    });
    for (const role of policy.roles)
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-role'](),
        value: role.key + ' · ' + role.actions.join(', '),
      });
    for (const b of policy.bindings)
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-binding'](),
        value: [
          b.role,
          b.accountId ??
            I18n['com.affine.plugins.confirm.record-everyone']() +
              ' · ' +
              b.native,
          ...(b.expiresAt
            ? [
                I18n['com.affine.plugins.scope.expires']() +
                  ' ' +
                  new Date(b.expiresAt).toLocaleString(currentLanguage()),
              ]
            : []),
        ].join(' · '),
      });
    if (policy.limits) {
      for (const [id, value] of Object.entries(policy.limits))
        fields.push({
          label: I18n['com.affine.plugins.confirm.record-limits'](),
          id,
          value: String(value),
        });
    }
    for (const entry of policy.offline ?? []) {
      fields.push({
        label: entry.persistent
          ? I18n['com.affine.plugins.confirm.record-persist-policy']()
          : I18n['com.affine.plugins.confirm.record-offline'](),
        id: entry.type,
        value: String(entry.seconds) + ' · ' + entry.fields.join(', '),
      });
    }
    for (const scope of policy.scopes ?? []) {
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-scope'](),
        id: scope.key,
        value: scope.bindings.length
          ? scope.bindings
              .map(b =>
                [
                  b.role,
                  b.accountId ??
                    I18n['com.affine.plugins.confirm.record-everyone']() +
                      ' · ' +
                      b.native,
                  ...(b.expiresAt
                    ? [
                        I18n['com.affine.plugins.scope.expires']() +
                          ' ' +
                          new Date(b.expiresAt).toLocaleString(
                            currentLanguage()
                          ),
                      ]
                    : []),
                ].join(' · ')
              )
              .join('\n')
          : I18n['com.affine.plugins.confirm.record-nobody'](),
      });
      for (const key of [
        'parent',
        'delegates',
        'counterReaders',
        'choices',
      ] as const) {
        const setting = scope[key];
        if (setting)
          fields.push({
            label: I18n['com.affine.plugins.confirm.record-scope'](),
            id: scope.key + ' · ' + key,
            value: JSON.stringify(setting),
          });
      }
      for (const entry of scope.policies ?? [])
        for (const rule of entry.rules)
          fields.push({
            label: I18n['com.affine.plugins.confirm.record-rules'](),
            id: scope.key + ' · ' + entry.type,
            value: JSON.stringify(rule),
          });
    }
    for (const r of policy.restrictions)
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-restriction'](),
        id: [
          I18n['com.affine.plugins.confirm.record-type']() + ' · ' + r.type,
          ...(r.record
            ? [
                I18n['com.affine.plugins.confirm.record-row']() +
                  ' · ' +
                  r.record,
              ]
            : []),
          ...(r.field
            ? [
                I18n['com.affine.plugins.confirm.record-field']() +
                  ' · ' +
                  r.field,
              ]
            : []),
        ].join(' / '),
        value:
          r.roles.join(', ') ||
          I18n['com.affine.plugins.confirm.record-nobody'](),
      });
    for (const d of data.definitions)
      fields.push({
        label: I18n['com.affine.plugins.confirm.record-definition'](),
        value: d.type + ' · ' + d.version,
        id: JSON.stringify(d),
      });
  };
  describe(I18n['com.affine.plugins.confirm.record-before'](), previous);
  describe(I18n['com.affine.plugins.confirm.record-after'](), proposed);
  return fields;
}

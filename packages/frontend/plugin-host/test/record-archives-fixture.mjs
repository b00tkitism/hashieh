import { collaboration } from './collaboration-fixture.mjs';
import { id as pluginId } from './host-fixture.mjs';

export const capabilities = [
  'records.read',
  'records.write',
  'records.export',
  'records.files.read',
  'records.files.write',
  'records.manage',
];
export const source = {
  type: 'entry',
  version: 1,
  fields: [
    { key: 'name', kind: 'text', required: true, unique: true },
    { key: 'asset', kind: 'attachment' },
    { key: 'file', kind: 'attachment' },
    { key: 'size', kind: 'number' },
  ],
};
export async function archiveFixture(
  t,
  { cloud = false, granted = capabilities, specs = [source], name } = {}
) {
  const review = { log: [], decide: () => true };
  const saved = [];
  const s = await collaboration(t, {
    personal: true,
    name,
    cloud,
    manifest: { sdkVersion: '1.1.0', capabilities: granted },
    plugin: {
      configure(host) {
        for (const spec of specs) host.registerRecordType(spec);
      },
      activate(ctx) {
        return ctx;
      },
    },
    hostOptions: {
      async confirmChange(change) {
        review.log.push(change);
        return review.decide(change);
      },
      async nativeSave(blob, name) {
        saved.push({ blob, name });
        return { saved: true };
      },
    },
  });
  const { ctx, ws } = s;
  const api = ctx.records;
  const entry = s.host.entries.get(pluginId);
  if (cloud) {
    const approval = 'sha256:' + '1'.repeat(64);
    Object.assign(entry.source, {
      approval,
      savedApproval: approval,
      hashes: new Set([approval]),
    });
  } else if (granted.includes('records.manage')) {
    for (const spec of specs) if (!spec.scope) await api.prepare(ws, spec.type);
  }
  const key = { type: 'entry', id: crypto.randomUUID() };
  const target = { ...key, field: 'asset' };
  const stage = (blob = new Blob(['کتاب'], { type: 'text/plain' })) =>
    api.stageAttachment(ws, target, blob);
  const read = file => api.readAttachment(ws, { ...target, file });
  const create = values =>
    api.create(ws, { ...key, values: { name: 'First', ...values } });
  return { ...s, review, saved, entry, api, key, target, stage, read, create };
}

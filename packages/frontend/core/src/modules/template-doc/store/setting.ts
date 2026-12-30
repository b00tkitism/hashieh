import { LiveData, Store } from '@toeverything/infra';
import { combineLatest, map } from 'rxjs';

import type { WorkspaceDBService } from '../../db';
import type { TemplateDocSettings } from '../type';

const legacy = 'templateDoc';
const fields = [
  'pageTemplateId',
  'journalTemplateId',
  'enablePageTemplate',
] as const;
const entry = (key: keyof TemplateDocSettings) => legacy + '.' + key;

export class TemplateDocSettingStore extends Store {
  constructor(private readonly dbService: WorkspaceDBService) {
    super();
  }

  get storageDocId() {
    return this.dbService.userdataDB$.value.settings.props.storageDocId;
  }

  /** Each field is a separate Yjs register, so selecting a journal template
   * on one device cannot undo a different page selection on another. An
   * explicit clear must also take precedence over a legacy selection. */
  readSetting() {
    const table = this.dbService.userdataDB$.value.settings;
    const previous = table.get(legacy)?.value as
      | TemplateDocSettings
      | undefined;
    const settings = { ...previous };
    const sources: (object | undefined)[] = [table, previous];
    for (const key of fields) {
      const current = table.get(entry(key))?.value;
      sources.push(current);
      if (current !== undefined)
        Object.assign(settings, { [key]: current?.value ?? undefined });
    }
    return { settings, sources };
  }

  watchIsLoading() {
    return this.dbService.userdataDB$
      .map(db => LiveData.from(db.settings.isLoading$, false))
      .flat();
  }

  watchSetting() {
    return this.dbService.userdataDB$
      .map(db =>
        LiveData.from(
          combineLatest(
            [legacy, ...fields.map(entry)].map(key => db.settings.get$(key))
          ).pipe(map(() => this.readSetting().settings)),
          this.readSetting().settings
        )
      )
      .flat();
  }

  watchSettingKey<T extends keyof TemplateDocSettings>(key: T) {
    return this.watchSetting().map(value => value[key]);
  }

  updateSettings(patch: TemplateDocSettings) {
    const table = this.dbService.userdataDB$.value.settings;
    const doc = this.dbService.tableDocs.get(table.props.storageDocId);
    if (!doc) throw new Error('Personal settings unavailable');
    doc.transact(() => {
      for (const key of fields)
        if (Object.hasOwn(patch, key)) {
          table.create({
            key: entry(key),
            value: { value: patch[key] ?? null },
          });
        }
    });
  }

  updateSetting<T extends keyof TemplateDocSettings>(
    key: T,
    value: TemplateDocSettings[T]
  ) {
    this.updateSettings({ [key]: value });
  }
}

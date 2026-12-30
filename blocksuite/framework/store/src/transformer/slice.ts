import { BlockModel } from '../model/block/block-model.js';
import {
  type DraftModel,
  draftWithMirror,
  toDraftModel,
} from '../model/block/draft.js';
import type { Store } from '../model/store/store.js';

type SliceData = {
  content: DraftModel[];
  workspaceId: string;
  pageId: string;
};

export class Slice {
  get content() {
    return this.data.content;
  }

  get docId() {
    return this.data.pageId;
  }

  get workspaceId() {
    return this.data.workspaceId;
  }

  constructor(readonly data: SliceData) {}

  static fromModels(doc: Store, models: DraftModel[] | BlockModel[]) {
    const draftModels = models.map(model =>
      draftWithMirror(
        doc,
        model instanceof BlockModel ? toDraftModel(model) : model
      )
    );
    return new Slice({
      content: draftModels,
      workspaceId: doc.workspace.id,
      pageId: doc.id,
    });
  }
}

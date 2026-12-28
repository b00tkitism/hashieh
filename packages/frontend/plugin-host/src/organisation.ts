import { collectionsAPI } from './collections';
import { commentsAPI } from './comments';
import type { DataContext } from './doc-handle';
import { foldersAPI } from './folders';
import { journalsAPI } from './journals';
import { userAPI } from './people';

/** Journals, folders, collections, the current user and comments. */
export function organisationAPI(context: DataContext) {
  return {
    journals: journalsAPI(context),
    folders: foldersAPI(context),
    collections: collectionsAPI(context),
    user: userAPI(context),
    comments: commentsAPI(context),
  };
}

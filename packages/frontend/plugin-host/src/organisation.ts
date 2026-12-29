import type { AccessContext } from './access-session';
import { collectionRules } from './collection-rules';
import { collectionsAPI } from './collections';
import { commentsAPI } from './comments';
import type { DataContext } from './doc-handle';
import { favoritesAPI } from './favorites';
import { foldersAPI } from './folders';
import { journalsAPI } from './journals';
import { userAPI } from './people';

/** Journals, folders, collections, the current user and comments. */
export function organisationAPI(
  context: DataContext,
  collaboration: AccessContext
) {
  return {
    journals: journalsAPI(context),
    folders: foldersAPI(context, collaboration),
    favorites: favoritesAPI(context, collaboration),
    collections: {
      ...collectionsAPI(context),
      ...collectionRules(context, collaboration),
    },
    user: userAPI(context),
    comments: commentsAPI(context, collaboration),
  };
}

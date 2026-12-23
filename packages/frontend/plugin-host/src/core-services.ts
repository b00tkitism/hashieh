import { CollectionService } from '../../core/src/modules/collection/services/collection';
import { DocsService } from '../../core/src/modules/doc/services/docs';
import { JournalService } from '../../core/src/modules/journal/services/journal';
import { OrganizeService } from '../../core/src/modules/organize/services/organize';
import { TagService } from '../../core/src/modules/tag/service/tag';
import { WorkbenchService } from '../../core/src/modules/workbench/services/workbench';
import { WorkspacePropertyService } from '../../core/src/modules/workspace-property/services/workspace-property';

// The framework finds a service by its class object, so a plugin cannot name
// one that it did not get from here. Only loaded for internals plugins. The
// members that plugins may use are declared in the SDK's internals package,
// and test/sdk-contract.mjs compares them with these classes.
export const coreServices = Object.freeze({
  DocsService,
  TagService,
  WorkspacePropertyService,
  JournalService,
  CollectionService,
  OrganizeService,
  WorkbenchService,
});

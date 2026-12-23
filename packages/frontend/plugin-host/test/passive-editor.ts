// The editor extension and the store of a build or session without plugins.
export { PluginViewBridge } from '../src/editor-lifecycle';
export { recordMaps } from '../src/records';
export {
  removeBlockData,
  replaceBlockData,
  snapshotMiddleware,
} from '../src/snapshot';
export {
  addBlockCopy,
  BlockSchemaExtension,
  defineBlockSchema,
  deleteJoinedBlock,
  deleteReplacedBlocks,
  Text,
  transferHooks,
} from '@blocksuite/affine/store';
export { TestWorkspace } from '@blocksuite/affine/store/test';

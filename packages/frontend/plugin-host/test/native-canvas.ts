// The editor code that acts on a canvas, bundled once, so that the tests run
// the real models, frame manager, connector routing and Undo.
export {
  EdgelessFrameManager,
  EdgelessFrameManagerIdentifier,
} from '../../../../blocksuite/affine/blocks/frame/src/frame-manager';
export { connectorWatcherExtension } from '../../../../blocksuite/affine/gfx/connector/src/connector-watcher';
export { canvasTools } from '../src/canvas-native';
export {
  EdgelessCRUDExtension,
  SurfaceBlockSchemaExtension,
} from '@blocksuite/affine/blocks/surface';
export { Bound } from '@blocksuite/affine/global/gfx';
export {
  ConnectorMode,
  DatabaseBlockSchemaExtension,
  EdgelessTextBlockSchemaExtension,
  FrameBlockSchemaExtension,
  ImageBlockSchemaExtension,
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
  ShapeType,
  TableBlockSchemaExtension,
} from '@blocksuite/affine/model';
export { EditPropsStore } from '@blocksuite/affine/shared/services';
export { BlockStdScope } from '@blocksuite/affine/std';
export { effects } from '@blocksuite/affine/std/effects';
export { GfxControllerIdentifier } from '@blocksuite/affine/std/gfx';
export { Text } from '@blocksuite/affine/store';
export { TestWorkspace } from '@blocksuite/affine/store/test';

/** A reference in a database row opens its containing database. On the
 * whiteboard, navigate to the note that contains the referencing block. */
export function backlinkTarget(link: {
  blockId: string;
  parentFlavour?: string;
  parentBlockId?: string;
  displayMode?: string;
  noteBlockId?: string;
}) {
  const mode =
    link.displayMode === 'edgeless' ? ('edgeless' as const) : ('page' as const);
  let blockId = link.blockId;
  if (mode === 'edgeless' && link.noteBlockId) {
    blockId = link.noteBlockId;
  } else if (link.parentFlavour === 'affine:database' && link.parentBlockId) {
    blockId = link.parentBlockId;
  }
  return { mode, blockId };
}

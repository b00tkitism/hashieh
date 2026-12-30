import { type Enrollment, enrollment } from '@affine/realtime/records';

function freeze(value: unknown) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
}

// Large rosters are expensive to validate repeatedly. Cache only the
// immutable parse result, never RecordRights, a grant, or an access decision.
// Every call supplies the complete row read under the authorization lock.
// Byte-for-byte equality also detects out-of-band edits with no revision bump.
export class ParsedEnrollments {
  private readonly rows = new Map<
    string,
    { source: string; value: Enrollment }
  >();

  read(
    workspace: string,
    extension: string,
    row: unknown
  ): Enrollment | null | undefined {
    const key = JSON.stringify([workspace, extension]);
    if (row === undefined || row === null) {
      this.rows.delete(key);
      return null;
    }
    const source = JSON.stringify(row);
    const cached = this.rows.get(key);
    if (cached?.source === source) return cached.value;
    this.rows.delete(key);
    const result = enrollment.safeParse(row);
    if (!result.success) return;
    // At most four large policies and one revision per namespace. Skip
    // normal small enrollments and unusually large/corrupt stored rows.
    if (source.length >= 16 * 1024 && source.length <= 512 * 1024) {
      if (this.rows.size >= 4) {
        const oldest = this.rows.keys().next();
        if (!oldest.done) this.rows.delete(oldest.value);
      }
      freeze(result.data);
      this.rows.set(key, { source, value: result.data });
    }
    return result.data;
  }
}

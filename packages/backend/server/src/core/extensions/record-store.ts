import {
  dataOfRecord,
  type RecordRequest,
  type RecordType,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

export type Stored = {
  record_id: string;
  revision: string;
  sequence: bigint | null;
  fields: unknown;
  bytes: number;
  created_by: string;
  updated_by: string;
  created_at: Date;
  updated_at: Date;
};
export function readRow(row: Stored, schema: RecordType) {
  return dataOfRecord.parse({
    id: row.record_id,
    type: schema.type,
    version: row.revision,
    schemaVersion: schema.version,
    values: row.fields,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at.getTime(),
    updatedAt: row.updated_at.getTime(),
    ...(row.sequence !== null ? { sequence: Number(row.sequence) } : {}),
  });
}
export const scopeOf = ({
  workspaceId,
  extensionId,
  type,
}: Pick<RecordRequest, 'workspaceId' | 'extensionId' | 'type'>) => Prisma.sql`
  workspace_id = ${workspaceId} AND extension_id = ${extensionId} AND type_id = ${type}
`;

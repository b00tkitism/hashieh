import type { UniComponent } from '@blocksuite/affine-shared/types';

import type { TypeInstance } from '../logical/type.js';

export type VariableRef = {
  type: 'ref';
  name: string;
};

export type Variable = {
  name: string;
  type: TypeInstance;
  propertyType: string;
  id: string;
  icon?: UniComponent;
};
export type Literal = {
  type: 'literal';
  value: unknown;
  /** Date filters may track local midnight. The literal is a snapshot for older clients. */
  relativeDays?: number;
};
// TODO support VariableRef
export type Value = Literal;

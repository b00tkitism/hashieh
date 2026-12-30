import { z } from 'zod';

export const recordKey = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_-]{0,47}$/)
  .refine(id => !Object.hasOwn(Object.prototype, id) && id !== 'prototype');

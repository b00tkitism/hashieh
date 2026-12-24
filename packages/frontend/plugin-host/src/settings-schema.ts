import Ajv, { type ErrorObject } from 'ajv';

type Schema = Record<string, unknown>;
type Property = {
  type?: unknown;
  format?: unknown;
  enum?: unknown;
  default?: unknown;
};

const propertiesOf = (schema: Schema | undefined) =>
  (schema?.properties ?? {}) as Record<string, Property>;

/** Settings that the form keeps in `ctx.secrets`, and never beside the others. */
export const secretNames = (schema: Schema | undefined) =>
  Object.entries(propertiesOf(schema)).flatMap(([key, property]) =>
    property?.format === 'secret' ? [key] : []
  );

/**
 * Required settings without a default start as what the form shows for them:
 * off, or an empty text. The others have to be chosen.
 */
export function emptySettings(schema: Schema | undefined) {
  const required: unknown[] = Array.isArray(schema?.required)
    ? schema.required
    : [];
  const empty: Record<string, false | ''> = {};
  for (const [key, property] of Object.entries(propertiesOf(schema))) {
    const { type, format, default: initial, enum: values } = property;
    if (
      required.includes(key) &&
      initial === undefined &&
      !values &&
      !['color', 'date', 'secret'].includes(format as string)
    ) {
      if (type === 'boolean') {
        empty[key] = false;
      } else if (type === 'string') {
        empty[key] = '';
      }
    }
  }
  return empty;
}

export function compileSettings(schema: Schema, canKeepSecrets: boolean) {
  if (schema.type !== 'object') {
    throw new Error('Settings schema must describe an object');
  }
  const secrets = new Set(secretNames(schema));
  const properties = propertiesOf(schema);
  for (const key of secrets) {
    const { type, ...rest } = properties[key];
    if (type !== 'string' || 'default' in rest || 'enum' in rest) {
      throw new Error(
        `The secret setting ${key} must be a string without a default`
      );
    }
    if (!canKeepSecrets) {
      throw new Error(`The secret setting ${key} needs the storage capability`);
    }
  }
  return (
    new Ajv({ strict: false, allErrors: true, useDefaults: true })
      // An empty text means that nothing was chosen.
      .addFormat('color', /^(?:#[\da-f]{6})?$/i)
      .addFormat('date', {
        validate: (value: string) =>
          !value ||
          (/^\d{4}-\d\d-\d\d$/.test(value) &&
            // Some engines turn the 31st of February into March.
            new Date(value + 'T00:00Z').toJSON()?.slice(0, 10) === value),
      })
      .addFormat('multiline', true)
      .compile({
        ...schema,
        properties: Object.fromEntries(
          Object.entries(properties).filter(([key]) => !secrets.has(key))
        ),
        ...(Array.isArray(schema.required)
          ? { required: schema.required.filter(key => !secrets.has(key)) }
          : {}),
      })
  );
}

/** The setting that an error is about, unless it is about all of them. */
export function settingOf({ instancePath, keyword, params }: ErrorObject) {
  const [, path] = instancePath.split('/');
  if (path !== undefined) {
    return path.replace(/~1/g, '/').replace(/~0/g, '~');
  }
  const key: unknown =
    keyword === 'additionalProperties'
      ? params.additionalProperty
      : keyword === 'required'
        ? params.missingProperty
        : undefined;
  return typeof key === 'string' ? key : undefined;
}

/** For developers, such as "size must be >= 1". The form has its own texts. */
export const describeErrors = (errors: ErrorObject[] | null | undefined) =>
  (errors ?? [])
    .map(error =>
      [
        error.keyword === 'required' ? undefined : settingOf(error),
        error.message,
      ]
        .filter(Boolean)
        .join(' ')
    )
    .join('; ') || 'Invalid settings';

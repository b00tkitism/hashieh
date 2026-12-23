import { type AIJson, type AIToolSchema, plainText } from './ai-schema';
import { PluginError } from './errors';

/** How chat shows the result of a tool to the user. The model sees it too. */
export type AIDisplay = {
  title?: string;
  markdown?: string;
  links?: { docId: string; blockId?: string; label: string }[];
};

export const displayLimits = Object.freeze({
  title: 200,
  markdown: 8000,
  links: 20,
  id: 256,
  label: 200,
});

function fail(message: string): never {
  throw new PluginError('invalid', `display.${message}`);
}

const isObject = (value: unknown): value is Record<string, AIJson> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function only(value: Record<string, AIJson>, place: string, keys: string[]) {
  const other = Object.keys(value).find(key => !keys.includes(key));
  if (other !== undefined) {
    fail(`${place}${other} is unknown`);
  }
}

function line(value: AIJson | undefined, place: string, maximum: number) {
  const text = typeof value === 'string' ? plainText(value, maximum) : '';
  return text || fail(`${place} must be a text that is not empty`);
}

function id(value: AIJson | undefined, place: string) {
  return typeof value === 'string' && value && value.length <= displayLimits.id
    ? value
    : fail(`${place} must be an ID`);
}

function checked(value: AIJson): AIDisplay {
  if (!isObject(value)) {
    throw new PluginError('invalid', 'display must be an object');
  }
  only(value, '', ['title', 'markdown', 'links']);
  const { title, markdown, links } = value;
  if (markdown !== undefined && typeof markdown !== 'string') {
    fail('markdown must be text');
  }
  if ((markdown?.length ?? 0) > displayLimits.markdown) {
    fail(`markdown is longer than ${displayLimits.markdown} characters`);
  }
  if (links !== undefined && !Array.isArray(links)) {
    fail('links must be a list');
  }
  if ((links?.length ?? 0) > displayLimits.links) {
    fail(`links has more than ${displayLimits.links} items`);
  }
  return {
    ...(title !== undefined && {
      title: line(title, 'title', displayLimits.title),
    }),
    ...(markdown && { markdown }),
    ...(links && {
      links: links.map((link, index) => {
        const place = `links.${index}`;
        if (!isObject(link)) {
          return fail(`${place} must be an object`);
        }
        only(link, `${place}.`, ['docId', 'blockId', 'label']);
        return {
          docId: id(link.docId, `${place}.docId`),
          ...(link.blockId !== undefined && {
            blockId: id(link.blockId, `${place}.blockId`),
          }),
          label: line(link.label, `${place}.label`, displayLimits.label),
        };
      }),
    }),
  };
}

/** Separates `display` from a result, unless the tool's schema has its own. */
export function takeDisplay(
  value: AIJson,
  schema: AIToolSchema | undefined
): { result: AIJson; display?: AIDisplay } {
  const properties =
    schema && 'properties' in schema ? schema.properties : undefined;
  if (
    !isObject(value) ||
    !Object.hasOwn(value, 'display') ||
    !properties ||
    Object.hasOwn(properties, 'display')
  ) {
    return { result: value };
  }
  const { display, ...result } = value;
  return { result, display: checked(display) };
}

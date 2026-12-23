type Text = { type: 'text'; value: string };
type Element = {
  type: 'element';
  tagName: string;
  properties: Record<string, string>;
  children: Node[];
};
type Node = Text | Element;

const words = (list: string) => new Set(list.split(' '));
const tags = words(
  'a abbr article aside b bdi bdo blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark ol p pre q rp rt ruby s samp section small span strong sub summary sup table tbody td tfoot th thead time tr u ul var wbr'
);
/** Nothing in these is meant to be read. Others only lose their own tag. */
const dropped = words(
  'base button embed form frame frameset head iframe input link math meta noscript object option script select style svg template textarea title'
);
const attributes = words(
  'align alt cite class colspan datetime dir headers height lang open reversed rowspan scope span start title value width'
);
const isLink = (url: string) => /^(?:https?|mailto):/i.test(url);
const isPicture = (url: string) =>
  /^https?:/i.test(url) ||
  /^data:image\/(?:png|jpeg|gif|webp|avif|svg\+xml)[;,]/i.test(url);

function convert(node: globalThis.Node, depth: number): Node[] {
  if (node.nodeType === 3) {
    return [{ type: 'text', value: node.nodeValue ?? '' }];
  }
  if (node.nodeType !== 1 || depth > 200) {
    return [];
  }
  const element = node as globalThis.Element;
  const tagName = element.localName;
  if (dropped.has(tagName)) {
    return [];
  }
  const children = [...element.childNodes].flatMap(child =>
    convert(child, depth + 1)
  );
  if (!tags.has(tagName)) {
    return children;
  }
  const properties: Record<string, string> = {};
  for (const { name, value } of element.attributes) {
    const isAllowed =
      name === 'href'
        ? tagName === 'a' && isLink(value.trim())
        : name === 'src'
          ? tagName === 'img' && isPicture(value.trim())
          : attributes.has(name);
    if (isAllowed) {
      properties[name] = value;
    }
  }
  return [{ type: 'element', tagName, properties, children }];
}

/**
 * HTML of a plugin as a tree with known elements and attributes only, so that
 * no script, style or address of another kind gets into a file.
 */
export function safeHTML(html: string) {
  // Such a document runs nothing and loads nothing.
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  return [...body.childNodes].flatMap(node => convert(node, 0));
}

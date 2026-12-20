import { parse, type DefaultTreeAdapterTypes } from 'parse5';

type Node = DefaultTreeAdapterTypes.Node;
type Element = DefaultTreeAdapterTypes.Element;

const isElement = (node: Node | null): node is Element => node !== null && 'tagName' in node;
const attribute = (element: Element, name: string) =>
  element.attrs.find((attr) => attr.name === name)?.value;
const clean = (text: string | undefined) => text?.replace(/\s+/gu, ' ').trim() || undefined;
type Heading = Element & { tagName: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' };
const isHeading = (node: Node): node is Heading => isElement(node) && /^h[1-6]$/.test(node.tagName);

function* walk(root: Node) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    yield node;
    if ('childNodes' in node) {
      for (let index = node.childNodes.length - 1; index >= 0; index -= 1)
        pending.push(node.childNodes[index]!);
    }
  }
}

function elementText(element: Element): string | undefined {
  let text = '';
  for (const node of walk(element)) {
    if ('value' in node && node.nodeName === '#text') text += node.value;
    if (text.length >= 1000) break;
  }
  return clean(text)?.slice(0, 300).trimEnd();
}

function anchorText(anchor: Element): string | undefined {
  for (let node: Node | null = anchor; node; node = 'parentNode' in node ? node.parentNode : null) {
    if (isHeading(node)) return elementText(node);
  }
  for (const node of walk(anchor)) {
    if (isHeading(node)) return elementText(node);
  }
  if (anchor.tagName !== 'a') return undefined;
  const siblings = anchor.parentNode?.childNodes ?? [];
  const next = siblings.slice(siblings.indexOf(anchor) + 1).find(isElement);
  return (next && isHeading(next) ? elementText(next) : undefined) ?? elementText(anchor);
}

export function extractTitles(html: string, fragment: string | undefined) {
  let pageTitle: string | undefined;
  let socialTitle: string | undefined;
  let anchor: Element | undefined;
  for (const node of walk(parse(html))) {
    if (!isElement(node)) continue;
    if (
      node.tagName === 'title' &&
      isElement(node.parentNode) &&
      node.parentNode.tagName === 'head'
    )
      pageTitle ??= elementText(node);
    if (node.tagName === 'meta' && attribute(node, 'property') === 'og:title')
      socialTitle ??= clean(attribute(node, 'content'))?.slice(0, 300).trimEnd();
    if (
      fragment &&
      (attribute(node, 'id') === fragment ||
        (node.tagName === 'a' && attribute(node, 'name') === fragment))
    )
      anchor ??= node;
  }
  return { pageTitle: pageTitle ?? socialTitle, anchorTitle: anchor && anchorText(anchor) };
}

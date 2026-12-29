import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  computePollDelayMs,
  morphChildren,
  patchElementHtml,
  resetPatchCache,
} from '../src/ui/dom-patch.js';

const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

interface MockAttr {
  name: string;
  value: string;
}

class MockNode {
  readonly nodeType: number;
  parentNode: MockNode | null = null;
  childNodes: MockNode[] = [];
  nodeValueWrites = 0;
  protected _nodeValue: string | null;

  constructor(nodeType: number, nodeValue: string | null = null) {
    this.nodeType = nodeType;
    this._nodeValue = nodeValue;
  }

  get nodeValue(): string | null {
    return this._nodeValue;
  }

  set nodeValue(value: string | null) {
    if (this._nodeValue !== value) {
      this.nodeValueWrites += 1;
      this._nodeValue = value;
    }
  }

  get firstChild(): MockNode | null {
    return this.childNodes[0] ?? null;
  }

  get nextSibling(): MockNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    if (index < 0) return null;
    return this.parentNode.childNodes[index + 1] ?? null;
  }

  get textContent(): string {
    if (this.nodeType === 3 || this.nodeType === 8) return this._nodeValue ?? '';
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = value;
      return;
    }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value.length > 0) this.insertBefore(new MockNode(3, value), null);
  }

  cloneNode(deep = false): MockNode {
    const clone = new MockNode(this.nodeType, this._nodeValue);
    if (deep) {
      for (const child of this.childNodes) {
        clone.insertBefore(child.cloneNode(true), null);
      }
    }
    return clone;
  }

  insertBefore(node: MockNode, reference: MockNode | null): MockNode {
    if (node.parentNode) node.parentNode.removeChild(node);
    if (reference && reference.parentNode !== this) {
      throw new Error('Reference node is not a child of this parent');
    }
    node.parentNode = this;
    if (reference === null) {
      this.childNodes.push(node);
    } else {
      const index = this.childNodes.indexOf(reference);
      this.childNodes.splice(index, 0, node);
    }
    return node;
  }

  removeChild(node: MockNode): MockNode {
    const index = this.childNodes.indexOf(node);
    if (index < 0) throw new Error('Node is not a child of this parent');
    this.childNodes.splice(index, 1);
    node.parentNode = null;
    return node;
  }

  appendChild(node: MockNode): MockNode {
    return this.insertBefore(node, null);
  }
}

class MockElement extends MockNode {
  readonly tagName: string;
  readonly namespaceURI: string;
  attributes: MockAttr[] = [];
  value = '';
  checked = false;
  selected = false;
  scrollTop = 0;
  scrollLeft = 0;
  selectedIndex = -1;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selectionDirection: string | null = null;

  constructor(tagName: string, namespaceURI: string) {
    super(1);
    this.tagName = namespaceURI === HTML_NS ? tagName.toUpperCase() : tagName;
    this.namespaceURI = namespaceURI;
  }

  get open(): boolean {
    return this.hasAttribute('open');
  }

  set open(value: boolean) {
    if (value) this.setAttribute('open', '');
    else this.removeAttribute('open');
  }

  private normalizeName(name: string): string {
    return this.namespaceURI === HTML_NS ? name.toLowerCase() : name;
  }

  getAttribute(name: string): string | null {
    const target = this.normalizeName(name);
    const attr = this.attributes.find((item) => item.name === target);
    return attr ? attr.value : null;
  }

  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }

  setAttribute(name: string, value: string): void {
    const target = this.normalizeName(name);
    const existing = this.attributes.find((item) => item.name === target);
    if (existing) existing.value = value;
    else this.attributes.push({ name: target, value });
  }

  removeAttribute(name: string): void {
    const target = this.normalizeName(name);
    this.attributes = this.attributes.filter((item) => item.name !== target);
  }

  set innerHTML(html: string) {
    this.parseInnerHtml(html);
  }

  protected parseInnerHtml(html: string): void {
    for (const child of [...this.childNodes]) this.removeChild(child);
    parseHtmlInto(this, html);
  }

  getElementsByTagName(tagName: string): MockElement[] {
    const target =
      this.namespaceURI === HTML_NS ? tagName.toUpperCase() : tagName;
    const result: MockElement[] = [];
    const visit = (node: MockNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof MockElement) {
          if (child.tagName === target) result.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return result;
  }

  syncFormDefaults(): void {
    if (this.namespaceURI !== HTML_NS) return;
    if (this.tagName === 'INPUT') {
      this.value = this.getAttribute('value') ?? '';
      this.checked = this.hasAttribute('checked');
    } else if (this.tagName === 'TEXTAREA') {
      this.value = this.textContent;
    } else if (this.tagName === 'SELECT') {
      const options = this.getElementsByTagName('option');
      const selected = options.findIndex((option) => option.hasAttribute('selected'));
      this.selectedIndex = selected >= 0 ? selected : options.length > 0 ? 0 : -1;
    } else if (this.tagName === 'OPTION') {
      this.selected = this.hasAttribute('selected');
    }
  }

  override cloneNode(deep = false): MockNode {
    const clone = new MockElement(this.tagName, this.namespaceURI);
    clone.attributes = this.attributes.map((attr) => ({ ...attr }));
    if (deep) {
      for (const child of this.childNodes) {
        clone.insertBefore(child.cloneNode(true), null);
      }
    }
    clone.syncFormDefaults();
    return clone;
  }
}

class MockTemplateElement extends MockElement {
  readonly content = new MockNode(11);

  constructor() {
    super('template', HTML_NS);
  }

  protected override parseInnerHtml(html: string): void {
    for (const child of [...this.content.childNodes]) this.content.removeChild(child);
    parseHtmlInto(this.content, html);
  }
}

class MockDocument {
  hidden = false;
  activeElement: MockNode | null = null;

  createElement(tagName: string): MockElement {
    if (tagName.toLowerCase() === 'template') return new MockTemplateElement();
    return new MockElement(tagName, HTML_NS);
  }

  createTextNode(text: string): MockNode {
    return new MockNode(3, text);
  }

  createComment(text: string): MockNode {
    return new MockNode(8, text);
  }
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function findTagEnd(html: string, start: number): number {
  let quote: string | null = null;
  for (let index = start; index < html.length; index += 1) {
    const ch = html[index]!;
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return index;
    }
  }
  return -1;
}

function parseAttributes(element: MockElement, text: string): void {
  const pattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const rawName = match[1]!;
    const rawValue = match[2] ?? match[3] ?? match[4] ?? '';
    element.setAttribute(rawName, decodeEntities(rawValue));
  }
}

function parseHtmlInto(parent: MockNode, html: string): void {
  interface Frame {
    node: MockNode;
    tag: string;
    namespace: string;
  }
  const stack: Frame[] = [{ node: parent, tag: '', namespace: HTML_NS }];
  const top = (): Frame => stack[stack.length - 1]!;
  let index = 0;

  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt === -1) {
      const text = html.slice(index);
      if (text.length > 0) top().node.insertBefore(new MockNode(3, decodeEntities(text)), null);
      break;
    }
    if (lt > index) {
      top().node.insertBefore(new MockNode(3, decodeEntities(html.slice(index, lt))), null);
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      const comment = end === -1 ? html.slice(lt + 4) : html.slice(lt + 4, end);
      top().node.insertBefore(new MockNode(8, comment), null);
      index = end === -1 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('</', lt)) {
      const gt = html.indexOf('>', lt + 2);
      const closeName = (gt === -1 ? html.slice(lt + 2) : html.slice(lt + 2, gt)).trim();
      index = gt === -1 ? html.length : gt + 1;
      const target = closeName.toLowerCase();
      for (let depth = stack.length - 1; depth >= 1; depth -= 1) {
        if (stack[depth]!.tag.toLowerCase() === target) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    const gt = findTagEnd(html, lt + 1);
    if (gt === -1) {
      top().node.insertBefore(new MockNode(3, decodeEntities(html.slice(lt))), null);
      break;
    }
    let tagContent = html.slice(lt + 1, gt);
    const selfClosing = tagContent.trimEnd().endsWith('/');
    if (selfClosing) tagContent = tagContent.trimEnd().slice(0, -1);
    const nameMatch = /^([a-zA-Z][^\s/>]*)/.exec(tagContent);
    if (!nameMatch) {
      top().node.insertBefore(new MockNode(3, decodeEntities(html.slice(lt, gt + 1))), null);
      index = gt + 1;
      continue;
    }
    const rawName = nameMatch[1]!;
    const lowerName = rawName.toLowerCase();
    const parentNamespace = top().namespace;
    const namespace =
      lowerName === 'svg' || parentNamespace === SVG_NS ? SVG_NS : HTML_NS;
    const element = new MockElement(rawName, namespace);
    parseAttributes(element, tagContent.slice(rawName.length));
    element.syncFormDefaults();
    top().node.insertBefore(element, null);
    index = gt + 1;
    const isVoid = namespace === HTML_NS && VOID_ELEMENTS.has(lowerName);
    if (!selfClosing && !isVoid) {
      stack.push({ node: element, tag: rawName, namespace });
    }
  }
}

const mockDocument = new MockDocument();
const globalScope = globalThis as unknown as { document?: Document };
const originalDocument = globalScope.document;
globalScope.document = mockDocument as unknown as Document;

afterAll(() => {
  if (originalDocument === undefined) {
    delete globalScope.document;
  } else {
    globalScope.document = originalDocument;
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  mockDocument.activeElement = null;
  mockDocument.hidden = false;
});

function createContainer(initialHtml = ''): HTMLElement {
  const element = new MockElement('div', HTML_NS);
  if (initialHtml) element.innerHTML = initialHtml;
  return element as unknown as HTMLElement;
}

function mockOf(element: HTMLElement): MockElement {
  return element as unknown as MockElement;
}

function childElements(element: MockElement): MockElement[] {
  return element.childNodes.filter((child): child is MockElement => child instanceof MockElement);
}

describe('computePollDelayMs', () => {
  it('returns undefined when the document is hidden', () => {
    expect(
      computePollDelayMs({ hidden: true, probingAgents: false, hasActiveWork: false }),
    ).toBeUndefined();
    expect(
      computePollDelayMs({ hidden: true, probingAgents: true, hasActiveWork: true }),
    ).toBeUndefined();
  });

  it('returns 1200 while background probes are still running', () => {
    expect(
      computePollDelayMs({ hidden: false, probingAgents: true, hasActiveWork: true }),
    ).toBe(1200);
    expect(
      computePollDelayMs({ hidden: false, probingAgents: true, hasActiveWork: false }),
    ).toBe(1200);
  });

  it('returns 2000 when tasks, workflows, or queued work are active', () => {
    expect(
      computePollDelayMs({ hidden: false, probingAgents: false, hasActiveWork: true }),
    ).toBe(2000);
  });

  it('returns 9000 when idle so newly dispatched work still appears', () => {
    expect(
      computePollDelayMs({ hidden: false, probingAgents: false, hasActiveWork: false }),
    ).toBe(9000);
  });
});

describe('patchElementHtml / morphChildren', () => {
  it('skips parsing and DOM mutation when the HTML is unchanged', () => {
    const container = createContainer();
    const html = '<div data-key="a"><span>hello</span></div>';
    expect(patchElementHtml(container, html)).toBe(true);
    const firstChild = container.firstChild;
    expect(firstChild).not.toBeNull();

    const createSpy = vi.spyOn(mockDocument, 'createElement');
    const insertSpy = vi.spyOn(MockNode.prototype, 'insertBefore');
    const removeSpy = vi.spyOn(MockNode.prototype, 'removeChild');
    const setAttrSpy = vi.spyOn(MockElement.prototype, 'setAttribute');
    const removeAttrSpy = vi.spyOn(MockElement.prototype, 'removeAttribute');

    expect(patchElementHtml(container, html)).toBe(false);
    expect(createSpy).not.toHaveBeenCalled();
    expect(insertSpy).not.toHaveBeenCalled();
    expect(removeSpy).not.toHaveBeenCalled();
    expect(setAttrSpy).not.toHaveBeenCalled();
    expect(removeAttrSpy).not.toHaveBeenCalled();
    expect(container.firstChild).toBe(firstChild);
  });

  it('reuses and reorders keyed nodes in place, updating text nodes in place', () => {
    const container = createContainer(
      '<div data-key="a">A</div><div data-key="b">B</div><div data-key="c">C</div>',
    );
    const [a, b, c] = childElements(mockOf(container));
    expect(a && b && c).toBeTruthy();
    const textA = a!.childNodes[0]!;

    const changed = patchElementHtml(
      container,
      '<div data-key="c">C2</div><div data-key="a">A2</div><div data-key="b">B2</div>',
    );
    expect(changed).toBe(true);

    const after = childElements(mockOf(container));
    expect(after).toHaveLength(3);
    expect(after[0]).toBe(c);
    expect(after[1]).toBe(a);
    expect(after[2]).toBe(b);
    expect(a!.childNodes[0]).toBe(textA);
    expect(textA.nodeValue).toBe('A2');
    expect(c!.childNodes[0]!.nodeValue).toBe('C2');
    expect(b!.childNodes[0]!.nodeValue).toBe('B2');
  });

  it('supports direct morphChildren keyed reuse from a template fragment', () => {
    const container = createContainer('<div data-key="a">A</div><div data-key="b">B</div>');
    const [a, b] = childElements(mockOf(container));
    const template = mockDocument.createElement('template') as unknown as MockTemplateElement;
    template.innerHTML = '<div data-key="b">B</div><div data-key="a">A</div>';

    morphChildren(
      container as unknown as Node,
      template.content as unknown as Node,
    );

    const after = childElements(mockOf(container));
    expect(after[0]).toBe(b);
    expect(after[1]).toBe(a);
  });

  it('falls back to tagName + position for unkeyed elements and removes leftovers', () => {
    const container = createContainer(
      '<section><span class="a">one</span><span class="b">two</span></section>',
    );
    const section = childElements(mockOf(container))[0]!;
    const [firstSpan, secondSpan] = childElements(section);
    expect(firstSpan && secondSpan).toBeTruthy();

    expect(
      patchElementHtml(
        container,
        '<section><span class="a">one-updated</span></section>',
      ),
    ).toBe(true);

    const spans = childElements(section);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toBe(firstSpan);
    expect(spans[0]!.childNodes[0]!.nodeValue).toBe('one-updated');
    expect(childElements(mockOf(container))[0]).toBe(section);
  });

  it('preserves user-toggled open state on <details data-preserve-open>', () => {
    const approvalHtml = (summary: string, raw: string) =>
      `<details data-preserve-open data-key="apr-raw:1"><summary>${summary}</summary><pre class="ac-pre">${raw}</pre></details>`;

    const container = createContainer(approvalHtml('查看原始参数', 'v1'));
    const details = childElements(mockOf(container))[0]!;
    expect(details.open).toBe(false);
    details.open = true;
    expect(details.hasAttribute('open')).toBe(true);

    expect(patchElementHtml(container, approvalHtml('查看原始参数 (新)', 'v2'))).toBe(true);
    expect(childElements(mockOf(container))[0]).toBe(details);
    expect(details.open).toBe(true);
    expect(details.hasAttribute('open')).toBe(true);
  });

  it('preserves a collapsed <details data-preserve-open> even when next HTML has open', () => {
    const settingsHtml = (label: string) =>
      `<details class="ac-sched-settings" open data-preserve-open data-key="sched-settings"><summary>${label}</summary></details>`;

    const container = createContainer(settingsHtml('调度并发与容错配置'));
    const details = childElements(mockOf(container))[0]!;
    expect(details.open).toBe(true);
    details.open = false;
    expect(details.hasAttribute('open')).toBe(false);

    expect(patchElementHtml(container, settingsHtml('调度并发与容错配置 (新)'))).toBe(true);
    expect(childElements(mockOf(container))[0]).toBe(details);
    expect(details.open).toBe(false);
    expect(details.hasAttribute('open')).toBe(false);
  });

  it('preserves the value and selection of a focused input while typing', () => {
    const formHtml = (value: string) =>
      `<form><input class="ac-input" name="id" value="${value}" /></form>`;

    const container = createContainer(formHtml('initial'));
    const form = childElements(mockOf(container))[0]!;
    const input = childElements(form)[0]!;
    expect(input.value).toBe('initial');

    input.value = 'typed-by-user';
    input.selectionStart = 4;
    input.selectionEnd = 9;
    mockDocument.activeElement = input;

    expect(patchElementHtml(container, formHtml('server-value'))).toBe(true);
    expect(childElements(mockOf(container))[0]).toBe(form);
    expect(childElements(form)[0]).toBe(input);
    expect(input.value).toBe('typed-by-user');
    expect(input.selectionStart).toBe(4);
    expect(input.selectionEnd).toBe(9);
    // The value attribute must also stay untouched while the control is focused.
    expect(input.getAttribute('value')).toBe('initial');

    // Once focus is gone, normal attribute diffing resumes.
    mockDocument.activeElement = null;
    expect(patchElementHtml(container, formHtml('server-2'))).toBe(true);
    expect(input.getAttribute('value')).toBe('server-2');
  });

  it('syncs live value/selected properties for unfocused controls but preserves focused input value', () => {
    const formHtml = (value: string, selected: 'a' | 'b') =>
      `<form><input class="ac-input" name="title" value="${value}" /><select name="choice"><option value="a"${selected === 'a' ? ' selected' : ''}>A</option><option value="b"${selected === 'b' ? ' selected' : ''}>B</option></select></form>`;

    const container = createContainer(formHtml('initial', 'a'));
    const form = childElements(mockOf(container))[0]!;
    const input = childElements(form)[0]!;
    const select = childElements(form)[1]!;
    const [optionA, optionB] = childElements(select);
    expect(optionA && optionB).toBeTruthy();
    expect(optionA!.selected).toBe(true);
    expect(optionB!.selected).toBe(false);

    input.value = 'stale-user-edit';
    optionA!.selected = true;
    optionB!.selected = false;

    expect(patchElementHtml(container, formHtml('server-value', 'b'))).toBe(true);
    expect(input.value).toBe('server-value');
    expect(optionA!.selected).toBe(false);
    expect(optionB!.selected).toBe(true);

    input.value = 'typed-by-user';
    mockDocument.activeElement = input;
    expect(patchElementHtml(container, formHtml('server-value-2', 'a'))).toBe(true);
    expect(input.value).toBe('typed-by-user');
    expect(input.getAttribute('value')).toBe('server-value');
    expect(optionA!.selected).toBe(true);
    expect(optionB!.selected).toBe(false);
  });

  it('updates text nodes in place only when nodeValue differs', () => {
    const cardHtml = (elapsed: string, label: string) =>
      `<div data-key="task:1"><span data-elapsed-start="1000">${elapsed}</span><p>${label}</p></div>`;

    const container = createContainer(cardHtml('1s', 'same'));
    const card = childElements(mockOf(container))[0]!;
    const span = childElements(card)[0]!;
    const paragraph = childElements(card)[1]!;
    const elapsedText = span.childNodes[0]!;
    const labelText = paragraph.childNodes[0]!;

    expect(patchElementHtml(container, cardHtml('2s', 'same'))).toBe(true);
    expect(span.childNodes[0]).toBe(elapsedText);
    expect(elapsedText.nodeValue).toBe('2s');
    expect(elapsedText.nodeValueWrites).toBe(1);

    expect(paragraph.childNodes[0]).toBe(labelText);
    expect(labelText.nodeValue).toBe('same');
    expect(labelText.nodeValueWrites).toBe(0);
  });

  it('preserves scroll offsets on reused scrollable containers', () => {
    const dagHtml = (status: string) =>
      `<div class="ac-dag-wrap" data-preserve-scroll="dag:wf1"><svg><g><text>${status}</text></g></svg></div>`;

    const container = createContainer(dagHtml('running'));
    const wrap = childElements(mockOf(container))[0]!;
    wrap.scrollLeft = 180;
    wrap.scrollTop = 12;

    expect(patchElementHtml(container, dagHtml('completed'))).toBe(true);
    expect(childElements(mockOf(container))[0]).toBe(wrap);
    expect(wrap.scrollLeft).toBe(180);
    expect(wrap.scrollTop).toBe(12);
  });

  it('keeps SVG subtrees in the SVG namespace across morphs and tag replacement', () => {
    const svgHtml = (shape: string) =>
      `<div class="wrap"><svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><g class="layer">${shape}</g></svg></div>`;

    const container = createContainer(svgHtml('<circle cx="1" cy="2" r="1"></circle>'));
    const wrap = childElements(mockOf(container))[0]!;
    const svg = childElements(wrap)[0]!;
    const group = childElements(svg)[0]!;
    const circle = childElements(group)[0]!;
    expect(svg.namespaceURI).toBe(SVG_NS);
    expect(circle.namespaceURI).toBe(SVG_NS);

    expect(patchElementHtml(container, svgHtml('<circle cx="5" cy="2" r="1"></circle>'))).toBe(
      true,
    );
    expect(childElements(wrap)[0]).toBe(svg);
    expect(childElements(svg)[0]).toBe(group);
    expect(childElements(group)[0]).toBe(circle);
    expect(circle.namespaceURI).toBe(SVG_NS);
    expect(circle.getAttribute('cx')).toBe('5');
    expect(svg.getAttribute('viewBox')).toBe('0 0 10 10');

    expect(
      patchElementHtml(
        container,
        svgHtml('<rect x="1" y="1" width="2" height="2"></rect>'),
      ),
    ).toBe(true);
    const rect = childElements(group)[0]!;
    expect(rect.tagName).toBe('rect');
    expect(rect.namespaceURI).toBe(SVG_NS);
    expect(rect.getAttribute('x')).toBe('1');
  });

  it('resetPatchCache forces the next patch to re-diff even with identical HTML', () => {
    const container = createContainer();
    const html = '<div data-key="a">value</div>';
    expect(patchElementHtml(container, html)).toBe(true);
    expect(patchElementHtml(container, html)).toBe(false);
    resetPatchCache(container);
    expect(patchElementHtml(container, html)).toBe(true);
  });

  it('preserves unfocused user edits inside data-preserve-inputs containers across re-renders', () => {
    const containerHtml = (
      inputValue: string,
      options?: {
        class?: string;
        disabled?: boolean;
        checkbox?: boolean;
        selected?: 'a' | 'b';
        notes?: string;
      },
    ) =>
      `<div data-key="agent-form:new"><div id="agent-form" class="ac-list${options?.class ? ` ${options.class}` : ''}" data-form-container="agent-form" data-preserve-inputs data-key="agent-form:new" role="region"><input class="ac-input" name="name" value="${inputValue}"${options?.disabled ? ' disabled' : ''} /><input type="checkbox" name="capabilities" value="vision"${options?.checkbox ? ' checked' : ''} /><select name="protocol"><option value="a"${options?.selected === 'a' ? ' selected' : ''}>A</option><option value="b"${options?.selected === 'b' ? ' selected' : ''}>B</option></select><textarea name="notes">${options?.notes ?? 'initial-notes'}</textarea></div></div>`;

    const container = createContainer(
      containerHtml('initial', { checkbox: true, selected: 'a', notes: 'initial-notes' }),
    );
    const wrapper = childElements(mockOf(container))[0]!;
    const form = childElements(wrapper)[0]!;
    const input = childElements(form)[0]!;
    const checkbox = childElements(form)[1]!;
    const select = childElements(form)[2]!;
    const [optionA, optionB] = childElements(select);
    const textarea = childElements(form)[3]!;
    expect(optionA && optionB).toBeTruthy();
    expect(input.value).toBe('initial');
    expect(checkbox.checked).toBe(true);
    select.selectedIndex = 0;
    textarea.value = 'initial-notes';
    expect(optionA!.selected).toBe(true);
    expect(textarea.value).toBe('initial-notes');

    // Simulate unfocused user edits across every control type.
    mockDocument.activeElement = null;
    input.value = 'typed-by-user';
    checkbox.checked = false;
    optionA!.selected = false;
    optionB!.selected = true;
    select.selectedIndex = 1;
    textarea.value = 'user notes';

    expect(
      patchElementHtml(
        container,
        containerHtml('server-default', {
          class: 'is-busy',
          disabled: true,
          checkbox: false,
          selected: 'a',
          notes: 'server notes',
        }),
      ),
    ).toBe(true);

    expect(childElements(mockOf(container))[0]).toBe(wrapper);
    expect(childElements(wrapper)[0]).toBe(form);
    expect(childElements(form)[0]).toBe(input);
    expect(input.value).toBe('typed-by-user');
    expect(input.getAttribute('value')).toBe('initial');
    expect(input.hasAttribute('disabled')).toBe(true);
    expect(checkbox.checked).toBe(false);
    expect(optionA!.selected).toBe(false);
    expect(optionB!.selected).toBe(true);
    expect(select.selectedIndex).toBe(1);
    expect(textarea.value).toBe('user notes');
    // Non-control attributes still sync while inputs are preserved.
    expect(form.getAttribute('class')).toBe('ac-list is-busy');
  });

  it('resets preserved inputs when the form data-key changes', () => {
    const formHtml = (key: string, value: string) =>
      `<div id="agent-form" class="ac-list" data-form-container="agent-form" data-preserve-inputs data-key="${key}" role="region"><input class="ac-input" name="name" value="${value}" /></div>`;

    const container = createContainer(formHtml('agent-form:new', 'initial'));
    const form = childElements(mockOf(container))[0]!;
    const input = childElements(form)[0]!;
    mockDocument.activeElement = null;
    input.value = 'user-edit';

    expect(patchElementHtml(container, formHtml('agent-form:other', 'other-default'))).toBe(true);
    const nextForm = childElements(mockOf(container))[0]!;
    expect(nextForm).not.toBe(form);
    expect(nextForm.getAttribute('data-key')).toBe('agent-form:other');
    const nextInput = childElements(nextForm)[0]!;
    expect(nextInput).not.toBe(input);
    expect(nextInput.value).toBe('other-default');

    const schedulingHtml = (key: string) =>
      `<div id="scheduling-form" class="ac-list" data-form-container="scheduling-form" data-preserve-inputs data-key="${key}" role="region"><input name="maxConcurrentTasks" value="4" /></div>`;
    const schedulingContainer = createContainer(schedulingHtml('scheduling-form:0'));
    const schedulingForm = childElements(mockOf(schedulingContainer))[0]!;
    const schedulingInput = childElements(schedulingForm)[0]!;
    mockDocument.activeElement = null;
    schedulingInput.value = '99';

    expect(patchElementHtml(schedulingContainer, schedulingHtml('scheduling-form:1'))).toBe(true);
    const nextSchedulingForm = childElements(mockOf(schedulingContainer))[0]!;
    expect(nextSchedulingForm).not.toBe(schedulingForm);
    expect(childElements(nextSchedulingForm)[0]!.value).toBe('4');
  });

  it('does not preserve unfocused edits for controls outside data-preserve-inputs', () => {
    const html = (searchValue: string, selected: 'a' | 'b') =>
      `<div data-key="agent-group"><div id="agent-form" data-form-container="agent-form" data-preserve-inputs data-key="agent-form:new" role="region"><input name="name" value="form-initial" /></div><select data-action="set-agent-model"><option value="a"${selected === 'a' ? ' selected' : ''}>A</option><option value="b"${selected === 'b' ? ' selected' : ''}>B</option></select><input id="agent-search-input" value="${searchValue}" /></div>`;

    const container = createContainer(html('search-initial', 'a'));
    const group = childElements(mockOf(container))[0]!;
    const form = childElements(group)[0]!;
    const formInput = childElements(form)[0]!;
    const externalSelect = childElements(group)[1]!;
    const [optionA, optionB] = childElements(externalSelect);
    const searchInput = childElements(group)[2]!;
    expect(optionA && optionB).toBeTruthy();

    mockDocument.activeElement = null;
    formInput.value = 'form-user-edit';
    searchInput.value = 'search-user-edit';
    optionA!.selected = true;
    optionB!.selected = false;

    expect(patchElementHtml(container, html('search-server', 'b'))).toBe(true);
    expect(formInput.value).toBe('form-user-edit');
    expect(searchInput.value).toBe('search-server');
    expect(optionA!.selected).toBe(false);
    expect(optionB!.selected).toBe(true);
  });
});

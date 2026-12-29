const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
const FOCUS_PRESERVE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT']);
const PRESERVE_INPUT_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION']);
const PRESERVED_CONTROL_ATTRIBUTES = new Set(['value', 'checked', 'selected']);
const SCROLL_PRESERVE_CLASSES = new Set(['ac-dag-wrap', 'ac-pre', 'ac-modal-body']);

const patchCache = new WeakMap<HTMLElement, string>();

export const POLL_DELAY_PROBING_MS = 1200;
export const POLL_DELAY_ACTIVE_MS = 2000;
export const POLL_DELAY_IDLE_MS = 9000;

function isElementNode(node: Node): node is Element {
  return node.nodeType === 1;
}

function elementTagKey(element: Element): string {
  const namespace = element.namespaceURI ?? HTML_NAMESPACE;
  return `${namespace}|${element.tagName}`;
}

function shouldPreserveDetailsOpen(existing: Element, next: Element): boolean {
  return (
    existing.tagName.toUpperCase() === 'DETAILS' &&
    existing.hasAttribute('data-preserve-open') &&
    next.hasAttribute('data-preserve-open')
  );
}

function isFocusedFormControl(element: Element): boolean {
  if (!FOCUS_PRESERVE_TAGS.has(element.tagName.toUpperCase())) return false;
  return typeof document !== 'undefined' && document.activeElement === element;
}

function isInsidePreservedForm(element: Element): boolean {
  let current: Node | null = element.parentNode;
  while (current) {
    if (isElementNode(current) && current.hasAttribute('data-preserve-inputs')) {
      return true;
    }
    current = current.parentNode;
  }
  return false;
}

function isPreservedFormControl(element: Element): boolean {
  return (
    PRESERVE_INPUT_TAGS.has(element.tagName.toUpperCase()) &&
    isInsidePreservedForm(element)
  );
}

function shouldPreserveScroll(element: Element): boolean {
  if (element.hasAttribute('data-preserve-scroll')) return true;
  const className = element.getAttribute('class');
  if (!className) return false;
  for (const part of className.split(/\s+/)) {
    if (SCROLL_PRESERVE_CLASSES.has(part)) return true;
  }
  return false;
}

interface SavedControlState {
  value?: string;
  checked?: boolean;
  selectedIndex?: number;
  selectedValues?: string[];
  selectionStart?: number | null;
  selectionEnd?: number | null;
  selectionDirection?: 'forward' | 'backward' | 'none' | null;
}

function captureControlState(element: Element): SavedControlState {
  const state: SavedControlState = {};
  const tag = element.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const control = element as unknown as HTMLInputElement;
    if (typeof control.value === 'string') state.value = control.value;
    if (tag === 'INPUT' && typeof control.checked === 'boolean') {
      state.checked = control.checked;
    }
    if (typeof control.selectionStart === 'number') state.selectionStart = control.selectionStart;
    if (typeof control.selectionEnd === 'number') state.selectionEnd = control.selectionEnd;
    const direction = control.selectionDirection;
    if (direction === 'forward' || direction === 'backward' || direction === 'none') {
      state.selectionDirection = direction;
    }
  } else if (tag === 'SELECT') {
    const select = element as unknown as HTMLSelectElement;
    if (typeof select.selectedIndex === 'number') state.selectedIndex = select.selectedIndex;
    if (select.selectedOptions) {
      state.selectedValues = Array.from(select.selectedOptions).map((option) => option.value);
    }
  }
  return state;
}

function restoreControlState(element: Element, state: SavedControlState): void {
  const tag = element.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const control = element as unknown as HTMLInputElement;
    if (state.value !== undefined && control.value !== state.value) {
      control.value = state.value;
    }
    if (tag === 'INPUT' && state.checked !== undefined && control.checked !== state.checked) {
      control.checked = state.checked;
    }
    if (
      state.selectionStart !== undefined &&
      state.selectionStart !== null &&
      state.selectionEnd !== undefined &&
      state.selectionEnd !== null &&
      isFocusedFormControl(element) &&
      typeof control.setSelectionRange === 'function'
    ) {
      try {
        control.setSelectionRange(
          state.selectionStart,
          state.selectionEnd,
          state.selectionDirection ?? undefined,
        );
      } catch {
        // Input types such as email/number reject selection APIs; state is still intact.
      }
    }
    return;
  }
  if (tag === 'SELECT') {
    const select = element as unknown as HTMLSelectElement;
    if (state.selectedValues && select.options) {
      for (const option of Array.from(select.options)) {
        const shouldSelect = state.selectedValues.includes(option.value);
        if (option.selected !== shouldSelect) option.selected = shouldSelect;
      }
    } else if (
      state.selectedIndex !== undefined &&
      select.selectedIndex !== state.selectedIndex
    ) {
      select.selectedIndex = state.selectedIndex;
    }
  }
}

function syncAttributes(existing: Element, next: Element): void {
  const preserveOpen = shouldPreserveDetailsOpen(existing, next);
  const focusedControl = isFocusedFormControl(existing);
  const preservedControl = isPreservedFormControl(existing);

  for (const attr of Array.from(existing.attributes)) {
    const name = attr.name;
    if (preserveOpen && name === 'open') continue;
    if (preservedControl && PRESERVED_CONTROL_ATTRIBUTES.has(name)) continue;
    if (!next.hasAttribute(name)) {
      existing.removeAttribute(name);
    }
  }

  for (const attr of Array.from(next.attributes)) {
    const name = attr.name;
    if (preserveOpen && name === 'open') continue;
    // Never clobber what the user is currently typing/selecting.
    if (focusedControl && (name === 'value' || name === 'checked')) continue;
    // Open forms keep live control state; server defaults must not overwrite user edits.
    if (preservedControl && PRESERVED_CONTROL_ATTRIBUTES.has(name)) continue;
    const value = attr.value;
    if (existing.getAttribute(name) !== value) {
      existing.setAttribute(name, value);
    }
  }
}

function syncFormControlProperties(existing: Element, next: Element): void {
  const tag = existing.tagName.toUpperCase();
  if (tag === 'INPUT') {
    const input = existing as unknown as HTMLInputElement;
    const type = (next.getAttribute('type') ?? 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      input.checked = next.hasAttribute('checked');
    }
    if (type !== 'file') {
      input.value = next.getAttribute('value') ?? '';
    }
    return;
  }
  if (tag === 'TEXTAREA') {
    const textarea = existing as unknown as HTMLTextAreaElement;
    textarea.value = next.textContent ?? '';
    return;
  }
  if (tag === 'OPTION') {
    const option = existing as unknown as HTMLOptionElement;
    option.selected = next.hasAttribute('selected');
  }
}

function morphNode(existing: Node, next: Node): void {
  if (existing.nodeType !== next.nodeType) return;

  if (existing.nodeType === 3 || existing.nodeType === 8) {
    if (existing.nodeValue !== next.nodeValue) {
      existing.nodeValue = next.nodeValue;
    }
    return;
  }

  if (!isElementNode(existing) || !isElementNode(next)) return;

  const preserveScroll = shouldPreserveScroll(existing);
  const scrollTop = preserveScroll ? existing.scrollTop : 0;
  const scrollLeft = preserveScroll ? existing.scrollLeft : 0;
  const focusedControl = isFocusedFormControl(existing);
  const preservedControl = isPreservedFormControl(existing);
  const savedControlState =
    focusedControl || preservedControl ? captureControlState(existing) : undefined;

  syncAttributes(existing, next);
  morphChildren(existing, next);

  if (savedControlState) {
    restoreControlState(existing, savedControlState);
  } else if (!focusedControl && !preservedControl) {
    syncFormControlProperties(existing, next);
  }
  if (preserveScroll) {
    if (existing.scrollTop !== scrollTop) existing.scrollTop = scrollTop;
    if (existing.scrollLeft !== scrollLeft) existing.scrollLeft = scrollLeft;
  }
}

function cloneFromNext(next: Node): Node {
  return next.cloneNode(true);
}

function canMatchUnkeyed(existing: Node, next: Node): boolean {
  if (isElementNode(next)) {
    if (!isElementNode(existing)) return false;
    if (existing.getAttribute('data-key')) return false;
    return elementTagKey(existing) === elementTagKey(next);
  }
  if (next.nodeType === 3 || next.nodeType === 8) {
    return existing.nodeType === next.nodeType;
  }
  return false;
}

function findUnkeyedMatch(
  existingChildren: Node[],
  used: Set<Node>,
  next: Node,
  preferredIndex: number,
  cursor: number,
): { node: Node; index: number } | null {
  const candidateAt = existingChildren[preferredIndex];
  if (candidateAt && !used.has(candidateAt) && canMatchUnkeyed(candidateAt, next)) {
    return { node: candidateAt, index: preferredIndex };
  }
  for (let index = cursor; index < existingChildren.length; index += 1) {
    const candidate = existingChildren[index];
    if (!candidate || used.has(candidate)) continue;
    if (canMatchUnkeyed(candidate, next)) {
      return { node: candidate, index };
    }
  }
  for (let index = 0; index < existingChildren.length; index += 1) {
    const candidate = existingChildren[index];
    if (!candidate || used.has(candidate)) continue;
    if (canMatchUnkeyed(candidate, next)) {
      return { node: candidate, index };
    }
  }
  return null;
}

export function morphChildren(parent: Node, nextParent: Node): void {
  const nextChildren = Array.from(nextParent.childNodes);
  const existingChildren = Array.from(parent.childNodes);
  const used = new Set<Node>();

  const keyedQueues = new Map<string, Element[]>();
  for (const child of existingChildren) {
    if (!isElementNode(child)) continue;
    const key = child.getAttribute('data-key');
    if (!key) continue;
    const queue = keyedQueues.get(key);
    if (queue) queue.push(child);
    else keyedQueues.set(key, [child]);
  }

  const resolved: Array<{ existing: Node | null; next: Node }> = [];
  for (let index = 0; index < nextChildren.length; index += 1) {
    const next = nextChildren[index]!;
    let matched: Node | null = null;
    if (isElementNode(next)) {
      const key = next.getAttribute('data-key');
      if (key) {
        const queue = keyedQueues.get(key);
        const candidate = queue?.shift();
        if (candidate && elementTagKey(candidate) === elementTagKey(next)) {
          matched = candidate;
          used.add(candidate);
        }
        resolved[index] = { existing: matched, next };
      }
    }
  }

  let cursor = 0;
  for (let index = 0; index < nextChildren.length; index += 1) {
    if (resolved[index]) continue;
    const next = nextChildren[index]!;
    const match = findUnkeyedMatch(existingChildren, used, next, index, cursor);
    if (match) {
      used.add(match.node);
      if (match.index >= cursor) cursor = match.index + 1;
      resolved[index] = { existing: match.node, next };
    } else {
      resolved[index] = { existing: null, next };
    }
  }

  const finalNodes: Node[] = [];
  for (const entry of resolved) {
    if (entry.existing) {
      morphNode(entry.existing, entry.next);
      finalNodes.push(entry.existing);
    } else {
      finalNodes.push(cloneFromNext(entry.next));
    }
  }

  let reference = parent.firstChild;
  for (const node of finalNodes) {
    if (node === reference) {
      reference = reference.nextSibling;
    } else {
      parent.insertBefore(node, reference);
    }
  }
  while (reference) {
    const nextReference = reference.nextSibling;
    parent.removeChild(reference);
    reference = nextReference;
  }
}

export function patchElementHtml(container: HTMLElement, nextHtml: string): boolean {
  if (patchCache.get(container) === nextHtml) {
    return false;
  }
  const template = document.createElement('template');
  template.innerHTML = nextHtml;
  morphChildren(container, template.content);
  patchCache.set(container, nextHtml);
  return true;
}

export function resetPatchCache(container: HTMLElement): void {
  patchCache.delete(container);
}

export function computePollDelayMs(input: {
  hidden: boolean;
  probingAgents: boolean;
  hasActiveWork: boolean;
}): number | undefined {
  if (input.hidden) return undefined;
  if (input.probingAgents) return POLL_DELAY_PROBING_MS;
  if (input.hasActiveWork) return POLL_DELAY_ACTIVE_MS;
  return POLL_DELAY_IDLE_MS;
}

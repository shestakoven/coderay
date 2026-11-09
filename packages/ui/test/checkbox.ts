import { textOf, type Host } from './fake-tree';

// A checkbox, read from the fake tree: an <input type="checkbox"> or an element with role="checkbox" / "switch". Its name is its aria-label, else the text of the <label> around it.
// It is switched by its onChange (or its onClick when it has none) and the handler must flip the state it renders: the stand-in event carries no `checked`.
export const isCheckbox = (host: Host): boolean => (host.tag === 'input' && host.props.type === 'checkbox') || host.props.role === 'checkbox' || host.props.role === 'switch';

export const isOn = (box: Host): boolean => box.props.checked === true || box.props['aria-checked'] === true || box.props['aria-checked'] === 'true';

export function nameOf(box: Host): string {
  if (typeof box.props['aria-label'] === 'string') return box.props['aria-label'];
  for (let node = box.parent; node; node = node.parent) if (node.tag === 'label') return textOf(node).replace(/\s+/g, ' ').trim();
  return '';
}

export const toggleEvent = (box: Host): 'onChange' | 'onClick' => (typeof box.props.onChange === 'function' ? 'onChange' : 'onClick');

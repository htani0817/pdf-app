/* DOM を作る小さな道具。innerHTML は使わない(文字をそのまま textContent で入れるため、入力値が混ざっても安全)。 */

export function h(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    // CSP（style-src 'self'）は style 属性を止めるので、CSSOM で入れる（アプリで足した所）
    else if (key === 'style') node.style.cssText = value;
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    node.append(kid);
  }
  return node;
}

let uid = 0;
export const nextId = (prefix = 'k') => `${prefix}-${(uid += 1)}`;

const SVG_NS = 'http://www.w3.org/2000/svg';

/* SVG の部品を作る(innerHTML を使わない) */
export function svg(tag, attrs = {}, ...kids) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== null && value !== undefined && value !== false) node.setAttribute(key, String(value));
  }
  for (const kid of kids.flat()) if (kid) node.append(kid);
  return node;
}

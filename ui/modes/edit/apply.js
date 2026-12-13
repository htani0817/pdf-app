/* 置いたもの(objects.js)を、pdf-lib の文書に書き込む。
   ページの絵に描くもの(白で隠す・文字・画像)を先に、注釈・リンク・フォームの欄をそのあとに入れる。 */
import { drawTextBox, drawImageBox, drawRectBox, embedImageBytes } from '../../core/lib/pdfx.js';
import { addTextMarkup, addNote, addFreeText, addInk, addShape, addLine, addStamp, addLink } from '../../core/lib/annots.js';
import { createField } from '../../core/lib/forms.js';

const ORDER = ['whiteout', 'edittext', 'text', 'image', 'sign', 'mark', 'highlight', 'underline', 'strike', 'rect', 'ellipse', 'line', 'arrow', 'ink', 'freetext', 'stamp', 'note', 'link', 'field'];
export const APPLIED_TYPES = new Set(ORDER);

export async function applyObjects(doc, objects, geoms, { author = '' } = {}) {
  const pages = doc.getPages();
  const images = new Map();
  const list = objects.filter((o) => APPLIED_TYPES.has(o.type)).sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
  for (const o of list) {
    const page = pages[o.page];
    const g = geoms[o.page];
    if (!page || !g) continue;
    const common = { color: o.color, opacity: o.opacity ?? 1, author };
    switch (o.type) {
      case 'whiteout':
        drawRectBox(doc, page, g, o.box, { color: o.color || '#ffffff' });
        break;
      case 'edittext':
        drawRectBox(doc, page, g, { x: o.box.x - 1, y: o.box.y - 1, w: o.box.w + 2, h: o.box.h + 2 }, { color: o.bg || '#ffffff' });
        if (o.text) await drawTextBox(doc, page, g, o.box, o.text, { size: o.size, color: o.color });
        break;
      case 'text':
        if (o.text) await drawTextBox(doc, page, g, o.box, o.text, { size: o.size, color: o.color });
        break;
      case 'image':
      case 'sign':
      case 'mark': {
        if (!images.has(o.bytes)) images.set(o.bytes, await embedImageBytes(doc, o.bytes, o.mime));
        drawImageBox(doc, page, g, o.box, images.get(o.bytes), { opacity: o.opacity ?? 1 });
        break;
      }
      case 'highlight':
      case 'underline':
      case 'strike':
        addTextMarkup(doc, page, g, { highlight: 'Highlight', underline: 'Underline', strike: 'StrikeOut' }[o.type], o.rects, { ...common, contents: o.text || '' });
        break;
      case 'rect':
      case 'ellipse':
        addShape(doc, page, g, o.type === 'rect' ? 'Square' : 'Circle', o.box, { ...common, width: o.width, fill: o.fill });
        break;
      case 'line':
      case 'arrow':
        addLine(doc, page, g, o.a, o.b, { ...common, width: o.width, arrow: o.type === 'arrow' });
        break;
      case 'ink':
        addInk(doc, page, g, o.strokes, { ...common, width: o.width });
        break;
      case 'freetext':
        await addFreeText(doc, page, g, o.box, { ...common, text: o.text, size: o.size, fill: o.fill, border: o.border });
        break;
      case 'stamp':
        await addStamp(doc, page, g, o.box, { ...common, label: o.label, sub: o.sub });
        break;
      case 'note':
        addNote(doc, page, g, { x: o.box.x, y: o.box.y }, { ...common, contents: o.text || '' });
        break;
      case 'link':
        addLink(doc, page, g, o.box, { url: o.url, pageIndex: o.pageIndex });
        break;
      case 'field':
        await createField(doc, page, g, o.box, { kind: o.kind, name: o.name, options: o.options });
        break;
      default:
        break;
    }
  }
  return list.length;
}

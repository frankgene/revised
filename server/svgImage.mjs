import { SaxesParser } from 'saxes';

const svgNamespace = 'http://www.w3.org/2000/svg';
const editorNamespaces = new Set([
  'http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd',
  'http://www.inkscape.org/namespaces/inkscape',
]);
const metadataNamespaces = new Set([
  'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  'http://creativecommons.org/ns#',
  'http://web.resource.org/cc/',
  'http://purl.org/dc/elements/1.1/',
  'http://purl.org/dc/terms/',
]);
const staticElements = new Set((
  'svg g defs desc title metadata style symbol use switch view a path rect circle ellipse line polyline polygon ' +
  'text tspan textPath tref font font-face glyph missing-glyph hkern vkern image marker pattern mask clipPath linearGradient radialGradient stop ' +
  'filter feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix feDiffuseLighting ' +
  'feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB feFuncG feFuncR feGaussianBlur ' +
  'feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile feTurbulence'
).split(' '));
const fragment = /^#[^\s"'()<>\\]+$/u;
const embeddedImage = /^data:(image\/(?:png|jpeg|gif|webp|avif|bmp));base64,/iu;
// Matplotlib and some drawing programs emit this declaration. Saxes never fetches
// it. No internal subset, custom DTD, entity declarations or other URLs are allowed.
const svgDoctype = /^\s*svg(?:\s+PUBLIC\s+["']-\/\/W3C\/\/DTD SVG 1\.1\/\/EN["']\s+["']https?:\/\/www\.w3\.org\/Graphics\/SVG\/1\.1\/DTD\/svg11\.dtd["'])?\s*$/u;

class InvalidSvg extends Error {}
function reject() {
  throw new InvalidSvg();
}

function checkStyle(value) {
  // Disallow CSS escapes and resource-producing functions. Internal paint
  // servers and filters (e.g. url(#gradient)) do not require a network request.
  if (value.includes('/*')) {
    // Also inspect the original text: a comment marker can occur in a string.
    checkCssResources(value.replace(/\/\*[\s\S]*?(?:\*\/|$)/gu, ''));
  }
  checkCssResources(value);
}

function checkCssResources(css) {
  if (/[\\@]|(?:expression|image-set|image|src|paint|cross-fade|element)\s*\(|(?:javascript|vbscript)\s*:/iu.test(css)) reject();
  const local = /url\s*\(\s*(["']?)#[^\s"'()<>\\]+\1\s*\)/giu;
  if (/url\s*\(/iu.test(css.replace(local, ''))) reject();
}

function checkReference(tag, value, rasterMime) {
  const ref = value.trim();
  if (fragment.test(ref)) return;
  if (tag !== 'image' && tag !== 'feImage') reject();
  const match = embeddedImage.exec(ref);
  if (!match) reject();
  const data = ref.slice(match[0].length);
  if (!data || /[^a-zA-Z0-9+/=\t\r\n ]/u.test(data)) reject();
  const header = Buffer.from(data.slice(0, 1024), 'base64');
  if (rasterMime(header) !== match[1].toLowerCase()) reject();
}

// Validate the entire UTF-8 document before publishing its original bytes. Only
// static graphics may be viewed inline or embedded in exported Word documents.
export async function isStaticSvg(chunks, rasterMime) {
  const parser = new SaxesParser({ xmlns: true });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let depth = 0;
  let metadataDepth = 0;
  let style = null;
  parser.on('error', reject);
  parser.on('processinginstruction', reject);
  parser.on('doctype', text => { if (!svgDoctype.test(text)) reject(); });
  parser.on('xmldecl', ({ encoding }) => { if (encoding && !/^utf-?8$/iu.test(encoding)) reject(); });
  parser.on('opentag', ({ uri, local, attributes }) => {
    if (depth === 0 && (uri !== svgNamespace || local !== 'svg')) reject();
    if (++depth > 256 || style !== null) reject();
    if (uri === svgNamespace) {
      if (!staticElements.has(local)) reject();
      if (local === 'metadata' && !metadataDepth) metadataDepth = depth;
      if (local === 'style') style = [];
    } else if (!editorNamespaces.has(uri) && !(metadataDepth && metadataNamespaces.has(uri))) reject();
    for (const attribute of Object.values(attributes)) {
      if (attribute.uri === 'http://www.w3.org/2000/xmlns/') continue;
      const name = attribute.local.toLowerCase();
      const value = attribute.value;
      if (name.startsWith('on') || ['base', 'src', 'srcset', 'ping', 'action', 'formaction'].includes(name)) reject();
      if (name === 'href') checkReference(local, value, rasterMime);
      else if (name === 'style' || /[\\(]/u.test(value)) checkStyle(value);
    }
  });
  parser.on('text', value => style?.push(value));
  parser.on('cdata', value => style?.push(value));
  parser.on('closetag', () => {
    if (style !== null) checkStyle(style.join(''));
    style = null;
    if (metadataDepth === depth) metadataDepth = 0;
    depth--;
  });
  try {
    for await (const chunk of chunks) parser.write(decoder.decode(chunk, { stream: true }));
    parser.write(decoder.decode()).close();
    return true;
  } catch (error) {
    if (error instanceof InvalidSvg || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return false;
    throw error;
  }
}

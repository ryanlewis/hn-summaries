// Which encoding a fetched HTML page is in, in the HTML standard's order: byte order mark,
// Content-Type charset, a <meta> declaration in the first 1024 bytes, then UTF-8.

const META_SCAN_BYTES = 1024;

// One comment, tag, or other markup. Matching whole tags keeps a "<meta" inside a comment
// or an attribute value from counting; an unclosed comment runs to the end. A quote only
// opens a value straight after "=", so a stray one can't swallow the next tag.
const MARKUP =
  /<!(?=--)[\s\S]*?(?:-->|$)|<\/?[a-z][\w:-]*(?=[\s/>])(?:[^>=]|=\s*"[^"]*"|=\s*'[^']*'|=(?!\s*["']))*>|<[!/?][^>]*>/gi;
const ATTRIBUTE =
  /([^\s>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/g;
const CHARSET_PARAM = /charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;"'][^\s;]*))/i;

/** A decoder for `label`, or undefined when the label is missing or not supported. */
function decoderFor(label: string | undefined): TextDecoder | undefined {
  if (label === undefined) return undefined; // TextDecoder would default to UTF-8
  try {
    return new TextDecoder(label);
  } catch {
    return undefined;
  }
}

/** The charset parameter of a Content-Type value (the header, or a <meta> content). */
function charsetParam(contentType: string): string | undefined {
  const m = CHARSET_PARAM.exec(contentType);
  return m?.[1] ?? m?.[2] ?? m?.[3];
}

function bomDecoder(bytes: Uint8Array): TextDecoder | undefined {
  const [a, b, c] = bytes;
  if (a === 0xef && b === 0xbb && c === 0xbf) return new TextDecoder("utf-8");
  if (a === 0xfe && b === 0xff) return new TextDecoder("utf-16be");
  if (a === 0xff && b === 0xfe) return new TextDecoder("utf-16le");
  return undefined;
}

function metaDecoder(bytes: Uint8Array): TextDecoder | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, META_SCAN_BYTES));
  for (const [markup] of head.matchAll(MARKUP)) {
    if (!/^<meta[\s/]/i.test(markup)) continue;
    const attrs = new Map<string, string>();
    for (const m of markup.slice("<meta".length).matchAll(ATTRIBUTE)) {
      const name = m[1].toLowerCase();
      if (!attrs.has(name)) attrs.set(name, m[2] ?? m[3] ?? m[4] ?? "");
    }
    const isContentType = attrs.get("http-equiv")?.toLowerCase() === "content-type";
    const decoder = decoderFor(
      attrs.get("charset") ??
        (isContentType ? charsetParam(attrs.get("content") ?? "") : undefined),
    );
    if (!decoder) continue;
    // Two substitutions the standard makes. The declaration was readable as ASCII, so the
    // page can't be UTF-16.
    if (decoder.encoding.startsWith("utf-16")) return new TextDecoder("utf-8");
    if (decoder.encoding === "x-user-defined") return new TextDecoder("windows-1252");
    return decoder;
  }
  return undefined;
}

/** Decode a page's bytes; `contentType` is its Content-Type header ("" if absent). */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  const decoder =
    bomDecoder(bytes) ??
    decoderFor(charsetParam(contentType)) ??
    metaDecoder(bytes) ??
    new TextDecoder("utf-8");
  return decoder.decode(bytes);
}

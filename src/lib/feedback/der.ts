/**
 * A minimal DER reader: just enough to walk Android's key attestation extension (KeyDescription),
 * including high tag numbers such as [709] attestationApplicationId. Throws on malformed input.
 */

export type Node = {
  /** 0 universal, 1 application, 2 context-specific, 3 private */
  cls: number;
  constructed: boolean;
  tag: number;
  /** The contents (value bytes only). */
  value: Uint8Array;
};

export function readAll(bytes: Uint8Array): Node[] {
  const out: Node[] = [];
  let i = 0;
  while (i < bytes.length) {
    const [node, next] = readOne(bytes, i);
    out.push(node);
    i = next;
  }
  return out;
}

export function readOne(bytes: Uint8Array, start = 0): [Node, number] {
  let i = start;
  const need = (n: number) => {
    if (i + n > bytes.length) throw new Error('DER: truncated');
  };
  need(1);
  const first = bytes[i++];
  const cls = first >> 6;
  const constructed = (first & 0x20) !== 0;
  let tag = first & 0x1f;
  if (tag === 0x1f) {
    tag = 0;
    for (let k = 0; ; k++) {
      need(1);
      const b = bytes[i++];
      tag = tag * 128 + (b & 0x7f);
      if (!(b & 0x80)) break;
      if (k > 4) throw new Error('DER: tag too long');
    }
  }
  need(1);
  let length = bytes[i++];
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 4) throw new Error('DER: bad length');
    need(n);
    length = 0;
    for (let k = 0; k < n; k++) length = length * 256 + bytes[i++];
  }
  need(length);
  return [{ cls, constructed, tag, value: bytes.subarray(i, i + length) }, i + length];
}

export const children = (n: Node) => readAll(n.value);

export function int(n: Node): number {
  if (n.cls !== 0 || (n.tag !== 2 && n.tag !== 10)) throw new Error('DER: expected INTEGER/ENUMERATED');
  if (n.value.length > 6) throw new Error('DER: integer too large');
  let v = 0;
  for (const b of n.value) v = v * 256 + b;
  return v;
}

export function octets(n: Node): Uint8Array {
  if (n.cls !== 0 || n.tag !== 4) throw new Error('DER: expected OCTET STRING');
  return n.value;
}

/** The value inside an EXPLICIT context tag [tag] of an AuthorizationList, if present. */
export function explicit(list: Node[], tag: number): Node | undefined {
  const wrapped = list.find((n) => n.cls === 2 && n.tag === tag);
  return wrapped ? readOne(wrapped.value)[0] : undefined;
}

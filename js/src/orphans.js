// Orphaned marked content: text that the content stream marks with an MCID
// which no structure element references. A screen reader walks the structure
// tree, so such text is as invisible as untagged text — but the plain
// "is it inside an MCID sequence?" coverage test counts it as tagged. The
// extreme case is an empty StructTreeRoot over fully MCID-marked content,
// which used to score a clean 100.

const MIN_ORPHAN_CHARS_PER_PAGE = 10;

/**
 * @param {object|null} struct buildStructInfo() result
 * @param {object|null} text   collectTextStats() result
 * @returns {{ comparable: boolean, chars: number, mcids: number, pages: Array<{page:number, chars:number, mcids:number}> }}
 */
export function computeOrphans(struct, text) {
  const out = { comparable: false, chars: 0, mcids: 0, pages: [] };
  if (!struct || !struct.hasStructTreeRoot || !text || !text.mcidChars) return out;
  // A truncated walk or page-ambiguous references would produce false orphans.
  if (struct.truncated || struct.mcidAmbiguous) return out;
  out.comparable = true;
  for (const [pageKey, perMcid] of Object.entries(text.mcidChars)) {
    const page = Number(pageKey);
    const referenced = struct.referencedMcids.get(page);
    let chars = 0;
    let mcids = 0;
    for (const [mcidKey, n] of Object.entries(perMcid)) {
      if (referenced && referenced.has(Number(mcidKey))) continue;
      chars += n;
      mcids += 1;
    }
    out.chars += chars;
    out.mcids += mcids;
    if (chars >= MIN_ORPHAN_CHARS_PER_PAGE) out.pages.push({ page, chars, mcids });
  }
  return out;
}

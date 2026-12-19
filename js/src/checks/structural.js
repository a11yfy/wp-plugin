// Group: structural — is the document tagged at all?
import { MIN_DOC_TEXT_CHARS } from '../constants.js';
import { fail, failOrPass, inapplicable, item, pass, requireStruct } from '../check-utils.js';

export const structuralChecks = [
  {
    id: 'struct-tree-root',
    group: 'structural',
    // PDF/UA-1 requires a logical structure tree (ISO 14289-1, 7.1).
    run(ctx) {
      const struct = requireStruct(ctx);
      if (struct.hasStructTreeRoot) return pass();
      return fail([item(null, 'Document catalog has no StructTreeRoot — the PDF is untagged')]);
    },
  },
  {
    id: 'struct-tree-empty',
    group: 'structural',
    // A StructTreeRoot without a single structure element: formally "tagged",
    // in practice nothing for assistive technology to read (ISO 14289-1, 7.1).
    run(ctx) {
      const struct = requireStruct(ctx);
      if (!struct.hasStructTreeRoot) return inapplicable(); // struct-tree-root covers it
      if (struct.all.length === 0) {
        return fail([item(null, 'The structure tree exists but contains no structure elements')]);
      }
      return pass();
    },
  },
  {
    id: 'orphan-content',
    group: 'structural',
    // Content marked with an MCID that no structure element references
    // (Matterhorn 01-005 family / 06-ParentTree): invisible to screen readers
    // although it looks "tagged" in the content stream.
    run(ctx) {
      const struct = requireStruct(ctx);
      if (!struct.hasStructTreeRoot) return inapplicable();
      if (!ctx.text || !ctx.orphans) throw new Error('text extraction unavailable');
      if (!ctx.orphans.comparable) return inapplicable();
      return failOrPass(
        ctx.orphans.pages.map((o) => item(
          o.page,
          `~${o.chars} characters are marked as content but no structure element refers to them`,
        )),
        // Occurrences = orphaned marked-content sequences (what the report
        // shows as "N×"), not characters; the per-page items carry the
        // character estimate.
        ctx.orphans.chars >= 10 ? Math.max(1, ctx.orphans.mcids) : 0,
      );
    },
  },
  {
    id: 'markinfo-marked',
    group: 'structural',
    // MarkInfo dictionary with Marked=true (ISO 14289-1, 7.1).
    run(ctx) {
      const struct = requireStruct(ctx);
      if (struct.marked === true) return pass();
      if (struct.marked === false) return fail([item(null, 'MarkInfo/Marked is false')]);
      return fail([item(null, 'MarkInfo dictionary missing or has no Marked entry')]);
    },
  },
  {
    id: '01-007',
    group: 'structural',
    // Matterhorn 01-007: Suspects entry has a value of true.
    run(ctx) {
      const struct = requireStruct(ctx);
      if (struct.suspects === true) {
        return fail([item(null, 'MarkInfo/Suspects is true — the tagging is flagged as unreliable')]);
      }
      return pass();
    },
  },
  {
    id: '01-005',
    group: 'structural',
    // Matterhorn 01-005: content is neither tagged nor an artifact. Untagged
    // document → one document-level fail; tagged document → the deep variant
    // reports per-page untagged runs (with rects for the viewer overlay).
    run(ctx) {
      const struct = requireStruct(ctx);
      if (!ctx.text) throw new Error('text extraction unavailable');

      if (!struct.hasStructTreeRoot) {
        if (ctx.text.totalChars >= MIN_DOC_TEXT_CHARS) {
          return fail([
            item(null, `~${ctx.text.totalChars} characters of text content are neither tagged nor artifacts`),
          ]);
        }
        return inapplicable(); // no (extractable) text — likely scanned; covered elsewhere
      }

      const untagged = ctx.text.untagged || [];
      return failOrPass(
        untagged.map((u) => item(
          u.page,
          `~${u.chars} of ~${u.totalChars} characters on the page are neither tagged nor artifacts`,
          u.rects,
        )),
        untagged.reduce((sum, u) => sum + u.chars, 0),
      );
    },
  },
];

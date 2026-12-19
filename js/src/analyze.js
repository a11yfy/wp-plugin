// Main entry: analyze(arrayBuffer) -> Report.
// pdf-lib provides low-level object access (catalog, struct tree, annots);
// pdf.js provides text extraction for the scanned heuristic and 01-005.
import { PDFDocument } from 'pdf-lib';
import { ALL_CHECKS } from './checks/index.js';
import { item, runCheck } from './check-utils.js';
import { buildPageRefMap, collectPagesInfo } from './pages-info.js';
import { buildStructInfo } from './struct-walker.js';
import { collectTextStats, isScannedLikely } from './text-stats.js';
import { getEncryptDict } from './checks/encryption.js';
import { detectBlockers } from './doc-blockers.js';
import { computeOrphans } from './orphans.js';
import { buildReport } from './report.js';
import { ENGINE_VERSION } from './version.js';

export const version = ENGINE_VERSION;

// Checks whose verdict stays trustworthy on an encrypted file: the encryption
// dictionary itself is never encrypted, and the content-stream marked-content
// pass runs on pdf.js, which decrypts. Everything else reads strings/streams
// through pdf-lib, which cannot decrypt — their failures become 'error'.
const ENCRYPTION_SAFE_CHECKS = new Set(['26-001', '26-002', 'figure-untagged', 'graphics-untagged']);

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new Error('analyze() expects an ArrayBuffer or a typed array');
}

/**
 * Analyze a PDF for client-side detectable PDF/UA-1 (Matterhorn) issues.
 * @param {ArrayBuffer|Uint8Array} input
 * @param {string} [password] User password for encrypted PDFs — lets pdf.js
 *   open the document so text stats / coverage work. pdf-lib still reads with
 *   ignoreEncryption, so string values (alt text, /Lang, title) stay
 *   unreliable on encrypted files; such checks report 'error', never 'fail'.
 * @returns {Promise<object>} Report (see README for the stable contract)
 */
export async function analyze(input, password) {
  const bytes = toBytes(input);

  // pdf.js text stats (null when the document cannot be opened). pdf.js
  // transfers/detaches the buffer it is given — hand it a copy; pdf-lib only
  // reads, so it can share the caller's bytes (one copy instead of three).
  const rawStats = await collectTextStats(bytes.slice(), password);
  const passwordRequired = !!(rawStats && rawStats.passwordRequired);
  const textStats = rawStats && !rawStats.passwordRequired ? rawStats : null;

  // pdf-lib low-level document.
  const doc = await PDFDocument.load(bytes, {
    ignoreEncryption: true,
    updateMetadata: false,
    throwOnInvalidObject: false,
  });

  const ctx = {
    doc,
    context: doc.context,
    catalog: doc.catalog,
    text: textStats,
    struct: null,
    structError: null,
    pagesInfo: [],
    orphans: null,
  };
  const limits = [];

  let pageRefMap = new Map();
  try {
    pageRefMap = buildPageRefMap(doc);
    ctx.pagesInfo = collectPagesInfo(doc);
  } catch (err) {
    ctx.pagesInfoError = err;
    // Page-level checks (annotations, fonts, /Tabs) silently see nothing —
    // the verdict must not be trusted as complete.
    limits.push('pages-unreadable');
  }

  try {
    ctx.struct = buildStructInfo(doc, pageRefMap);
  } catch (err) {
    ctx.structError = err instanceof Error ? err : new Error(String(err));
  }
  if (ctx.struct && ctx.struct.truncated) limits.push('struct-truncated');

  ctx.orphans = computeOrphans(ctx.struct, textStats);

  const encrypted = getEncryptDict(ctx) !== undefined || doc.isEncrypted === true;

  let checks = ALL_CHECKS.map((check) => runCheck(check, ctx));
  if (encrypted) {
    limits.push('encrypted');
    checks = checks.map((c) => {
      if (c.status !== 'fail' || ENCRYPTION_SAFE_CHECKS.has(c.id)) return c;
      // 01-005 on a tagged file only reads the (decrypted) content pass.
      if (c.id === '01-005' && ctx.struct && ctx.struct.hasStructTreeRoot) return c;
      return {
        ...c,
        status: 'error',
        count: 0,
        items: [item(null, 'Encrypted file: this check cannot read the encrypted objects — verified during remediation')],
      };
    });
  }

  let pages = 0;
  try {
    pages = doc.getPageCount();
  } catch {
    pages = textStats ? textStats.pages : 0;
  }

  if (textStats) {
    if (textStats.pagesScanned < textStats.pages) limits.push('text-pages');
    if (textStats.graphicsPagesScanned < textStats.pagesScanned) limits.push('graphics-pages');
  } else if (!passwordRequired) {
    limits.push('text-unavailable');
  }

  const struct = ctx.struct;
  let tagged = !!(struct && struct.hasStructTreeRoot && struct.marked === true);
  if (encrypted && !tagged && textStats && textStats.marked === true && textStats.hasStructTree) {
    // pdf-lib could not see the (encrypted, object-stream) catalog entries.
    tagged = true;
  }
  const blockers = detectBlockers(ctx);

  // Orphaned MCID text is as unreadable as untagged text — it joins the
  // coverage penalty (the check above lists it separately).
  const orphanChars = ctx.orphans && ctx.orphans.comparable ? ctx.orphans.chars : 0;
  const coverage = {
    untaggedChars: (textStats ? textStats.untaggedCharsRaw || 0 : 0) + orphanChars,
    totalChars: textStats ? textStats.totalChars : 0,
  };

  return buildReport({
    pages,
    tagged,
    encrypted,
    passwordRequired,
    signed: blockers.signed,
    xfa: blockers.xfa,
    portfolio: blockers.portfolio,
    scannedLikely: isScannedLikely(textStats),
    checks,
    coverage,
    limits,
  });
}

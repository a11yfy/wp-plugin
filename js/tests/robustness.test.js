// Engine 0.9.0 audit fixes: a verdict that cannot see the whole document
// must never be a clean, green 100 — empty structure trees, orphaned marked
// content, encrypted object streams, Headers/IDs tables, Hungarian text.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName } from 'pdf-lib';
import { analyze } from '../src/analyze.js';
import { detectLanguage } from '../src/lang-detect.js';
import { TAGGED_FIXTURES, availableFixtures, expectValidReport, loadFixture } from './helpers.js';

const byId = (report, id) => report.checks.find((c) => c.id === id);
const tagged = availableFixtures(TAGGED_FIXTURES).find(([n]) => n === 'testdoc_fixed.tagged.pdf');
const hasQpdf = (() => {
  try {
    execFileSync('qpdf', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a11yfy-engine-'));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

async function mutateStructRoot(mutator) {
  const doc = await PDFDocument.load(new Uint8Array(loadFixture(tagged[1])), { updateMetadata: false });
  const root = doc.catalog.lookup(PDFName.of('StructTreeRoot'), PDFDict);
  mutator(doc, root);
  const bytes = await doc.save({ useObjectStreams: false });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

describe.skipIf(!tagged)('empty / orphaned structure trees (engine 0.9.0)', () => {
  it('the untouched tagged fixture has no orphaned content and is not partial', async () => {
    const report = await analyze(loadFixture(tagged[1]));
    expectValidReport(report);
    expect(byId(report, 'struct-tree-empty').status).toBe('pass');
    expect(byId(report, 'orphan-content').status).not.toBe('fail');
    expect(report.limits).not.toContain('struct-truncated');
  });

  it('an empty StructTreeRoot /K is a critical fail, never a green 100', async () => {
    const buf = await mutateStructRoot((doc, root) => {
      root.set(PDFName.of('K'), doc.context.obj([]));
      root.delete(PDFName.of('ParentTree'));
    });
    const report = await analyze(buf);
    expectValidReport(report);
    expect(byId(report, 'struct-tree-empty').status).toBe('fail');
    expect(byId(report, 'orphan-content').status).toBe('fail');
    expect(report.score).toBeLessThanOrEqual(40);
    expect(report.risk).toBe('critical');
  });

  it('content whose structure elements were cut away is reported as orphaned', async () => {
    const buf = await mutateStructRoot((doc, root) => {
      // Keep only the first top-level element (and its descendants).
      const k = root.lookup(PDFName.of('K'));
      const docElem = k instanceof PDFArray ? k.lookup(0, PDFDict) : k;
      const kids = docElem.lookup(PDFName.of('K'));
      if (kids instanceof PDFArray && kids.size() > 1) {
        docElem.set(PDFName.of('K'), doc.context.obj([kids.get(0)]));
      }
    });
    const report = await analyze(buf);
    const check = byId(report, 'orphan-content');
    expect(check.status).toBe('fail');
    expect(check.count).toBeGreaterThan(0);
    expect(report.score).toBeLessThan(100);
  });
});

describe.skipIf(!tagged || !hasQpdf)('encrypted files (engine 0.9.0)', () => {
  const encrypt = (name, userPw) => {
    const out = path.join(tmpDir, name);
    execFileSync('qpdf', [
      '--object-streams=generate', '--encrypt', userPw, 'owner-secret', '256', '--', tagged[1], out,
    ]);
    return out;
  };

  it('owner-password-only + object streams: not a blocker, not a false "untagged critical"', async () => {
    const report = await analyze(loadFixture(encrypt('owner-only.pdf', '')));
    expectValidReport(report);
    expect(report.encrypted).toBe(true);
    expect(report.passwordRequired).toBe(false);
    expect(report.tagged).toBe(true);
    expect(report.partial).toBe(true);
    expect(report.limits).toContain('encrypted');
    // pdf-lib cannot read the catalog — must surface as 'error', not 'fail'.
    expect(byId(report, 'struct-tree-root').status).not.toBe('fail');
    expect(byId(report, 'markinfo-marked').status).not.toBe('fail');
    expect(report.risk).not.toBe('critical');
  });

  it('a user (open) password is reported as passwordRequired', async () => {
    const report = await analyze(loadFixture(encrypt('user-pw.pdf', 'open-secret')));
    expect(report.encrypted).toBe(true);
    expect(report.passwordRequired).toBe(true);
    expect(report.partial).toBe(true);
    // Unreadable without the password — never "low risk".
    expect(report.score).toBe(0);
    expect(report.risk).toBe('critical');
  });
});

describe('15-003 tables organized with Headers/IDs (engine 0.9.0)', () => {
  async function tableDoc({ thId, tdHeaders }) {
    const doc = await PDFDocument.create();
    const page = doc.addPage();
    const ctx = doc.context;
    const pageRef = doc.getPage(0).ref;
    const root = ctx.obj({ Type: 'StructTreeRoot' });
    const rootRef = ctx.register(root);
    const th = ctx.obj({ Type: 'StructElem', S: 'TH', Pg: pageRef, K: [] });
    if (thId) th.set(PDFName.of('ID'), ctx.obj(thId));
    const td = ctx.obj({ Type: 'StructElem', S: 'TD', Pg: pageRef, K: [] });
    if (tdHeaders) td.set(PDFName.of('A'), ctx.obj({ O: 'Table', Headers: [thId] }));
    const thRef = ctx.register(th);
    const tdRef = ctx.register(td);
    const tr = ctx.obj({ Type: 'StructElem', S: 'TR', K: [thRef, tdRef] });
    const trRef = ctx.register(tr);
    const table = ctx.obj({ Type: 'StructElem', S: 'Table', K: [trRef] });
    const tableRef = ctx.register(table);
    root.set(PDFName.of('K'), ctx.obj([tableRef]));
    doc.catalog.set(PDFName.of('StructTreeRoot'), rootRef);
    doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }));
    void page;
    const bytes = await doc.save();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }

  it('a TH referenced through TD /Headers needs no Scope', async () => {
    const report = await analyze(await tableDoc({ thId: 'h1', tdHeaders: true }));
    expect(byId(report, '15-003').status).toBe('pass');
  });

  it('a TH with neither Scope nor a Headers-organized table still fails', async () => {
    const report = await analyze(await tableDoc({ thId: 'h1', tdHeaders: false }));
    expect(byId(report, '15-003').status).toBe('fail');
  });
});

describe('Hungarian language detection (engine 0.9.0)', () => {
  it('detects short, article-heavy Hungarian administrative text', () => {
    const sample = `A kérelmet a hivatal a beérkezést követő napon bírálja el, és a döntésről
      a kérelmezőt is értesíti. A határidő a hiánypótlás idejével meghosszabbodik, a
      döntés ellen pedig a közléstől számított tizenöt napon belül lehet fellebbezni.`;
    expect(detectLanguage(sample)).toBe('hu');
  });
});

describe('06-002 pdfuaid:part forms', () => {
  // _xmpText pre-seeded: getXmpText() reads the cached value first.
  const run = async (xmp) => {
    const { metadataChecks } = await import('../src/checks/metadata.js');
    const check = metadataChecks.find((c) => c.id === '06-002');
    return check.run({ _xmpText: xmp }).status;
  };

  it('accepts an element with an inline xmlns declaration (our pipeline output)', async () => {
    expect(await run('<rdf:Description><pdfuaid:part xmlns:pdfuaid="http://www.aiim.org/pdfua/ns/id/">1</pdfuaid:part></rdf:Description>')).toBe('pass');
  });

  it('accepts the attribute form and a custom prefix', async () => {
    expect(await run('<rdf:Description xmlns:ua="http://www.aiim.org/pdfua/ns/id/" ua:part="1"/>')).toBe('pass');
  });

  it('rejects a document without a part number', async () => {
    expect(await run('<rdf:Description><dc:format>application/pdf</dc:format> part of a series</rdf:Description>')).toBe('fail');
  });
});

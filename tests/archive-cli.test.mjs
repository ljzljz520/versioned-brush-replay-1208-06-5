import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const cli = path.join(root, 'src', 'node', 'archive-cli.js');

test('archivist CLI signs, holds and groups a review report with source spans', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'wbab-cli-'));
  try {
    execFileSync(process.execPath, [
      cli,
      '--tape', path.join(root, 'data/tapes/upgrade.wbtp'),
      '--ledger', path.join(root, 'data/archive/upgrade.wbab'),
      '--out', out,
      '--store', path.join(out, 'store.jsonl'),
      '--volume', 'upgrade',
    ], { stdio: 'pipe' });

    const base = path.join(out, 'upgrade');
    const report = JSON.parse(fs.readFileSync(path.join(base, 'report.json'), 'utf8'));
    assert.equal(report.bookmarks, 3);
    assert.equal(report.signed, 2);
    assert.equal(report.held, 1);
    assert.equal(report.invalidRecords, 0);

    const review = JSON.parse(fs.readFileSync(path.join(base, 'review.json'), 'utf8'));
    assert.equal(review.signed.length, 2, 'two signed pages to review');
    assert.equal(review.toVerify.length, 1, 'one held call to verify');
    assert.equal(review.supplemented.length, 0);
    // Every signed page names its source-stream span for re-verification.
    for (const s of review.signed) {
      assert.ok(s.sourceSpan && s.sourceSpan.firstPos != null && s.sourceSpan.lastEnd != null);
      assert.ok(fs.existsSync(path.join(out, s.png)), 'signed PNG exists');
    }
    assert.equal(review.toVerify[0].state, 'held');
    assert.equal(review.toVerify[0].holdKind, 'version-unresolved');

    // Outputs are physically separated by state.
    assert.ok(fs.readdirSync(path.join(base, 'signed')).length >= 2);
    assert.ok(fs.readdirSync(path.join(base, 'held')).length >= 1);
    assert.ok(fs.existsSync(path.join(base, 'pending')));

    // Re-running is idempotent: no duplicate signatures appear.
    execFileSync(process.execPath, [
      cli,
      '--tape', path.join(root, 'data/tapes/upgrade.wbtp'),
      '--ledger', path.join(root, 'data/archive/upgrade.wbab'),
      '--out', out, '--store', path.join(out, 'store.jsonl'), '--volume', 'upgrade',
    ], { stdio: 'pipe' });
    const signEvents = fs.readFileSync(path.join(out, 'store.jsonl'), 'utf8')
      .trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.type === 'sign');
    assert.equal(signEvents.length, 2, 're-run does not duplicate signatures');
    const ids = new Set(signEvents.map((e) => e.id));
    assert.equal(ids.size, 2, 'signature ids are unique');
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

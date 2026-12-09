import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
const script = resolve(process.env.BACKUP_SYNC_SCRIPT || 'scripts/sync.mjs');
test('backup preserves force pushes, deleted refs, retagging, collisions; rejects atomically and recovers', () => {
  const root = mkdtempSync(join(tmpdir(), 'backup-test-'));
  const source = join(root, 'source'), destination = join(root, 'backup.git'), config = join(root, 'config.json');
  const env = { ...process.env, BACKUP_TEST: '1', BACKUP_TEST_BATCH: '16384',
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const run = (ok = true) => {
    const p = spawnSync(process.execPath, [script, config], { env, encoding: 'utf8' });
    assert.equal(p.status, ok ? 0 : 1, p.stdout + p.stderr); return p.stdout;
  };
  // A failed large import may add technical seed batches; captured refs must be unchanged.
  const refs = () => git(destination, 'show-ref').split('\n').filter(l => !l.endsWith(' refs/heads/backup-seed') && !l.includes(' refs/tags/backup-transfer/')).join('\n');
  try {
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', source]);
    execFileSync('git', ['init', '--bare', '--quiet', destination]);
    git(destination, 'config', 'receive.maxInputSize', '32768');
    git(destination, 'config', 'uploadpack.allowFilter', 'true');
    writeFileSync(config, JSON.stringify({ source, destination }));
    for (let i = 0; i < 5; i++) writeFileSync(join(source, `data${i}`), randomBytes(15000));
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'original');
    const first = git(source, 'rev-parse', 'HEAD');
    git(source, 'branch', 'gone'); git(source, 'branch', 'foo'); git(source, 'branch', 'backup-control');
    git(source, 'tag', '-a', 'v1', '-m', 'original annotation');
    const tag = git(source, 'rev-parse', 'v1');
    assert.match(run(), /lotes concluída/);
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/main'), first);
    assert.equal(git(destination, 'rev-parse', 'refs/tags/source/v1'), tag);
    assert.equal(git(destination, 'for-each-ref', '--format=%(refname)', 'refs/tags/backup-transfer/'), '');
    assert.match(run(), /sem alterações/);
    // Simulate an interrupted first import: only the seed chain and one direct
    // staging ref were published. Resume using filtered seed fetch plus full source.
    const stagedBlob = git(source, 'rev-parse', 'HEAD:data0');
    for (const ref of git(destination, 'for-each-ref', '--format=%(refname)').split('\n')) {
      if (ref !== 'refs/heads/backup-seed') git(destination, 'update-ref', '-d', ref);
    }
    git(destination, 'update-ref', `refs/tags/backup-transfer/${stagedBlob}`, stagedBlob);
    run();
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/main'), first);
    assert.equal(git(destination, 'for-each-ref', '--format=%(refname)', 'refs/tags/backup-transfer/'), '');
    const stable = refs();
    // A missing source must never publish a successful checkpoint or delete data.
    writeFileSync(config, JSON.stringify({ source: join(root, 'missing'), destination }));
    run(false); assert.equal(refs(), stable);
    writeFileSync(config, JSON.stringify({ source, destination }));
    git(source, 'checkout', '--orphan', 'rewrite');
    writeFileSync(join(source, 'new'), 'rewritten'); git(source, 'add', '.'); git(source, 'commit', '-qm', 'rewritten root');
    const rewritten = git(source, 'rev-parse', 'HEAD');
    git(source, 'branch', '-f', 'main', rewritten);
    git(source, 'branch', '-D', 'gone', 'foo'); git(source, 'branch', 'foo/bar');
    git(source, 'tag', '-fa', 'v1', '-m', 'replacement annotation');
    // Receive-side policy rejection proves --atomic leaves all refs unchanged.
    git(destination, 'config', 'receive.denyNonFastForwards', 'true');
    run(false); assert.equal(refs(), stable);
    git(destination, 'config', 'receive.denyNonFastForwards', 'false');
    run();
    assert.equal(git(destination, 'for-each-ref', '--format=%(refname)', 'refs/tags/backup-transfer/'), '');
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/main'), rewritten);
    assert.equal(git(destination, 'rev-parse', `refs/tags/history/heads/main/${first}`), first);
    assert.equal(git(destination, 'rev-parse', `refs/tags/history/tags/v1/${tag}`), tag);
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/gone'), first);
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/foo'), first);
    assert.equal(git(destination, 'rev-parse', 'refs/heads/source/foo%2Fbar'), rewritten);
    const state = JSON.parse(git(destination, 'show', 'backup-control:state.json'));
    assert.equal(state.observed['refs/heads/gone'], undefined);
    assert.equal(state.observed['refs/heads/main'], rewritten);
    assert.ok(git(destination, 'show', 'backup-control:README.md').includes('Backup privado'));
    git(destination, 'fsck', '--full', '--no-dangling');
    assert.match(run(), /sem alterações/);
    // A new reachable LFS pointer blocks publication before any ref changes.
    const beforeLfs = refs();
    writeFileSync(join(source, 'large.bin'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 123\n');
    git(source, 'add', '.'); git(source, 'commit', '-qm', 'LFS pointer');
    run(false); assert.equal(refs(), beforeLfs);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const test = process.env.BACKUP_TEST === '1';
const config = JSON.parse(readFileSync(process.argv[2] || 'config.json', 'utf8'));
if (!test && (config.source !== 'https://github.com/sungam3d/priston-tale-web.git' ||
    config.destination !== 'ssh://git@ssh.github.com:443/userprad/priston-tale-web-backup.git')) {
  throw new Error('Destino ou origem inesperados; revise a configuração.');
}
const dir = mkdtempSync(join(tmpdir(), 'persistent-backup-'));
let stage = 'initialization';
const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Persistent backup', GIT_AUTHOR_EMAIL: 'backup@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'Persistent backup', GIT_COMMITTER_EMAIL: 'backup@users.noreply.github.com' };
function git(args, input) {
  return execFileSync('git', ['-c', 'core.hooksPath=' + join(dir, 'no-hooks'),
    '-c', 'protocol.file.allow=' + (test ? 'always' : 'never'),
    '--git-dir=' + dir, ...args], {
      env, input, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024,
      timeout: 30 * 60 * 1000, stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
}
function push(args) {
  for (let attempt = 0; ; attempt++) {
    try { return git(args); } catch (error) {
      const specs = args.slice(args.indexOf('backup') + 1).filter(s => s.includes(':'));
      try {
        const current = refs(git(['ls-remote', '--heads', '--tags', 'backup']));
        if (specs.every(s => { const [oid, ref] = s.split(':'); return (current[ref] || '') === oid; })) return;
      } catch { /* Network may also be temporarily unavailable during reconciliation. */ }
      if (attempt >= 2 || !/Internal Server Error|HTTP 50[234]|Connection reset|Connection timed out|remote end hung up/i.test(String(error.stderr || ''))) throw error;
      report('Erro transitório do transporte; repetindo o lote com limite de tentativas.');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (attempt + 1) * 3000);
    }
  }
}
function refs(text) {
  return Object.fromEntries(text.split('\n').filter(Boolean).map(line => {
    const [oid, ref] = line.split(/\s+/); return [ref, oid];
  }).filter(([ref]) => !ref.endsWith('^{}')));
}
const sorted = obj => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => a.localeCompare(b, 'en')));
const digest = obj => createHash('sha256').update(JSON.stringify(sorted(obj))).digest('hex');
// A flat, reversible encoding avoids foo versus foo/bar conflicts after deletion/rename.
const encode = name => name.replaceAll('%', '%25').replaceAll('/', '%2F');
function mapping(ref) {
  const kind = ref.startsWith('refs/heads/') ? 'heads' : 'tags';
  const name = ref.slice(('refs/' + kind + '/').length);
  return { latest: `refs/${kind}/source/${encode(name)}`, archive: oid => `refs/tags/history/${kind}/${encode(name)}/${oid}` };
}
function blob(content) { return git(['hash-object', '-w', '--stdin'], content); }
function commitFiles(files, parent, message) {
  const tree = git(['mktree'], Object.entries(files).map(([name, content]) =>
    `100644 blob ${blob(content)}\t${name}\n`).join(''));
  return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
}
function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n');
}
function cleanupTechnical(remote) {
  const technical = Object.keys(remote).filter(ref => /^refs\/tags\/backup-transfer\/[0-9a-f]{40}$/.test(ref));
  try {
    for (let i = 0; i < technical.length; i += 100) {
      const batch = technical.slice(i, i + 100);
      push(['push', '--quiet', '--atomic', ...batch.map(ref => `--force-with-lease=${ref}:${remote[ref]}`),
        'backup', ...batch.map(ref => ':' + ref)]);
    }
  } catch { report('Backup íntegro; limpeza de referências técnicas será repetida na próxima execução.'); }
}
try {
  git(['init', '--bare', '--quiet', dir]);
  git(['config', 'gc.auto', '0']);
  // Exhaustive object reachability is essential: seed trees use object IDs as
  // filenames, while source trees use their original paths. Sparse packing can
  // otherwise resend identical blobs under these unrelated paths.
  git(['config', 'pack.useSparse', 'false']);
  git(['remote', 'add', 'source', config.source]);
  git(['remote', 'add', 'backup', config.destination]);
  stage = 'reading-source';
  const advertised = refs(git(['ls-remote', '--heads', '--tags', 'source']));
  if (!Object.keys(advertised).length) throw new Error('Empty source');
  stage = 'reading-backup';
  const remote = refs(git(['ls-remote', '--heads', '--tags', 'backup']));
  const oldControl = remote['refs/heads/backup-control'];
  let previous = null;
  if (oldControl) {
    git(['fetch', '--quiet', '--no-tags', 'backup', 'refs/heads/backup-control:refs/heads/backup-control']);
    previous = JSON.parse(git(['show', 'refs/heads/backup-control:state.json']));
    if (previous.source !== config.source || previous.schema !== 1) throw new Error('Unexpected backup metadata');
  }
  const intact = Object.entries(previous?.observed || {}).every(([ref, oid]) => {
    const m = mapping(ref); return remote[m.latest] === oid && remote[m.archive(oid)] === oid;
  });
  if (previous?.digest === digest(advertised) && intact) {
    cleanupTechnical(remote);
    report('Origem acessível e sem alterações; referências do último backup verificadas.');
  } else {
    stage = 'fetching-backup';
    if (!oldControl && remote['refs/heads/backup-seed']) {
      // A resumed first import needs seed commits/trees, not another multi-GB
      // download of blobs that the full source fetch will supply next.
      git(['fetch', '--quiet', '--no-tags', '--filter=blob:none', 'backup',
        '+refs/heads/backup-seed:refs/heads/backup-seed']);
    } else if (Object.keys(remote).length) git(['fetch', '--quiet', '--no-tags', 'backup',
      '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*']);
    stage = 'fetching-source';
    git(['fetch', '--quiet', '--no-tags', 'source',
      '+refs/heads/*:refs/incoming/heads/*', '+refs/tags/*:refs/incoming/tags/*']);
    const incoming = refs(git(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/incoming/']));
    const observed = sorted(Object.fromEntries(Object.entries(incoming).map(([ref, oid]) =>
      [ref.replace('refs/incoming/', 'refs/'), oid])));
    if (!Object.keys(observed).length) throw new Error('Empty fetch');
    stage = 'validating-objects';
    git(['fsck', '--connectivity-only', '--no-dangling']);
    // No checkout, hook, submodule, build or source workflow is ever executed.
    const lfs = git(['lfs', 'ls-files', '--all', '--long']);
    if (lfs) { stage = 'lfs-cost-approval-required'; throw new Error('LFS needs explicit storage/bandwidth budget approval'); }

    // Pre-seed large imports in bounded blob batches: GitHub rejects packs above 2 GiB.
    // These synthetic commits are separate from the byte-for-byte original history.
    const incomingRefs = Object.keys(incoming);
    const sourceObjects = new Set(git(['rev-list', '--objects', '--no-object-names', ...incomingRefs]).split('\n'));
    for (const [ref, oid] of Object.entries(remote)) {
      if (/^refs\/tags\/backup-transfer\/[0-9a-f]{40}$/.test(ref) && sourceObjects.has(oid)) git(['update-ref', ref, oid]);
    }
    const existingRefs = git(['for-each-ref', '--format=%(refname)', 'refs/heads/', 'refs/tags/']).split('\n').filter(Boolean);
    const objects = git(['rev-list', '--objects', '--no-object-names', ...incomingRefs,
      ...(existingRefs.length ? ['--not', ...existingRefs] : [])]);
    const sizes = objects ? git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], objects + '\n') : '';
    const blobs = sizes.split('\n').filter(Boolean).map(l => l.split(' '))
      .filter(([, type]) => type === 'blob').map(([oid, , size]) => ({ oid, size: Number(size) }));
    const batchSize = test ? Number(process.env.BACKUP_TEST_BATCH || 268435456) : 268435456;
    const totalBlobBytes = blobs.reduce((n, b) => n + b.size, 0);
    if (totalBlobBytes > batchSize * 3) {
      stage = 'seeding-large-import';
      let parent = remote['refs/heads/backup-seed'] || '';
      let batch = [], bytes = 0, batches = 0;
      const flush = () => {
        if (!batch.length) return;
        const tree = git(['mktree'], batch.map(b => `100644 blob ${b.oid}\t${b.oid}\n`).join(''));
        const commit = git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'Bounded object transfer']);
        // Direct blob refs make reuse exact even across unrelated trees/renames.
        // They are technical staging refs, removed only after final validation.
        push(['push', '--quiet', '--atomic', `--force-with-lease=refs/heads/backup-seed:${parent}`, 'backup',
          `${commit}:refs/heads/backup-seed`, ...batch.map(b => `${b.oid}:refs/tags/backup-transfer/${b.oid}`)]);
        git(['update-ref', 'refs/heads/backup-seed', commit]);
        parent = commit; batch = []; bytes = 0; batches++;
      };
      let remaining = totalBlobBytes;
      for (const b of blobs.sort((a, b) => b.size - a.size)) {
        if (remaining <= batchSize) break; // Leave at most one small batch for final publication.
        if (bytes + b.size > batchSize || batch.length >= 100) flush();
        batch.push(b); bytes += b.size; remaining -= b.size;
      }
      flush(); report(`Transferência inicial em ${batches} lotes concluída.`);
    }
    stage = 'preparing-transaction';
    const updates = new Map();
    const leases = [];
    function plan(ref, oid, immutable = false) {
      const old = remote[ref] || '';
      if (old === oid) return;
      if (immutable && old) throw new Error('Archive collision');
      git(['update-ref', ref, oid]);
      updates.set(ref, oid);
      leases.push(`--force-with-lease=${ref}:${old}`);
    }
    // Protect the prior tip too, including after a partial manual edit of latest refs.
    for (const [ref, oid] of Object.entries(previous?.observed || {})) plan(mapping(ref).archive(oid), oid, true);
    for (const [ref, oid] of Object.entries(observed)) {
      const m = mapping(ref);
      if (remote[m.latest]) plan(m.archive(remote[m.latest]), remote[m.latest], true);
      plan(m.archive(oid), oid, true);
      plan(m.latest, oid);
    }
    const now = new Date().toISOString();
    const state = { schema: 1, source: config.source, captured_at: now, digest: digest(observed), observed,
      default_branch: 'main', note: 'Deleted source refs remain at their last observed tip. All observed tips have permanent history tags.' };
    const readme = `# Backup privado persistente\n\nOrigem: ${config.source}\n\nÚltima alteração capturada: ${now}\n\n` +
      `Branches e tags: prefixo source/. Uma barra no nome original vira %2F; % vira %25. ` +
      `Tags history/heads/ e history/tags/ preservam permanentemente os objetos observados, incluindo force pushes. ` +
      `state.json registra os nomes e SHAs presentes na última captura; seu histórico registra exclusões. ` +
      `Referências excluídas na origem permanecem na última versão local.\n\n` +
      `backup-control contém só metadados. backup-seed, se presente, contém lotes técnicos para contornar o limite de 2 GiB por push. ` +
      `O histórico original permanece íntegro nas referências source/ e history/. Actions está desativado neste repositório.\n\n` +
      `Preserve créditos e avisos originais. Nenhuma licença adicional é concedida pelo backup. ` +
      `Não foi identificada licença geral na raiz da origem na implantação; o README original orienta clonar o projeto. ` +
      `Uso como arquivo privado, sem redistribuição do conteúdo.\n`;
    const control = commitFiles({ 'README.md': readme, 'state.json': JSON.stringify(state, null, 2) + '\n' }, oldControl,
      'Record successfully captured source references');
    plan('refs/heads/backup-control', control);
    stage = 'publishing-atomic-transaction';
    const seed = git(['for-each-ref', '--format=%(objectname)', 'refs/heads/backup-seed']);
    push(['push', '--quiet', '--atomic', ...leases, 'backup',
      ...(seed ? [`${seed}:refs/heads/backup-seed`] : []),
      ...[...updates].map(([ref, oid]) => `${oid}:${ref}`)]);
    stage = 'verifying-remote';
    const final = refs(git(['ls-remote', '--heads', '--tags', 'backup']));
    for (const [ref, oid] of updates) if (final[ref] !== oid) throw new Error('Post-push verification failed');
    stage = 'cleaning-technical-refs';
    // Source and history refs are never deleted; only our verified staging refs.
    cleanupTechnical(final);
    report(`Backup validado: ${Object.keys(observed).length} referências da origem capturadas; histórico preservado.`);
  }
} catch (error) {
  // Logs are public: never print private Git stderr, source contents, paths or credentials.
  console.error(`Backup falhou na etapa: ${stage}. O backup anterior foi preservado; consulte o guia de diagnóstico.`);
  if (!test && ['publishing-atomic-transaction', 'verifying-remote', 'seeding-large-import'].includes(stage)) {
    try {
      // Git diagnostics may disclose private paths: save only inside the private backup.
      const diagnostic = commitFiles({ 'diagnostic.json': JSON.stringify({
        stage, at: new Date().toISOString(), message: error.message.split('\n')[0],
        stderr: String(error.stderr || '').slice(-30000),
      }, null, 2) + '\n' }, null, 'Private backup failure diagnostics');
      git(['push', '--quiet', '--force', 'backup', `${diagnostic}:refs/heads/backup-diagnostics`]);
      console.error('Detalhes técnicos salvos somente na branch privada backup-diagnostics.');
    } catch { /* Diagnostic failure never changes captured source refs. */ }
  }
  if (test) console.error(error.message);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

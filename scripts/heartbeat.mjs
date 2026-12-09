// A real monthly repository commit prevents the 60-day public schedule idle cutoff.
// This runs before source access, so an unavailable source cannot stop the heartbeat.
const repo = 'userprad/priston-tale-web-backup-automation';
if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== 'refs/heads/main') process.exit(1);
const month = new Date().toISOString().slice(0, 7);
const fs = await import('node:fs');
if (fs.existsSync('heartbeat.txt') && fs.readFileSync('heartbeat.txt', 'utf8').trim() === month) process.exit(0);
const headers = { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28' };
const url = `https://api.github.com/repos/${repo}/contents/heartbeat.txt`;
const current = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
if (current.status !== 404 && !current.ok) throw new Error('Falha ao ler heartbeat');
const old = current.ok ? await current.json() : null;
const response = await fetch(url, { method: 'PUT', headers, signal: AbortSignal.timeout(30000),
  body: JSON.stringify({ message: 'Keep backup schedule active [skip ci]', branch: 'main',
    content: Buffer.from(month + '\n').toString('base64'), ...(old ? { sha: old.sha } : {}) }) });
if (!response.ok) throw new Error('Falha ao atualizar heartbeat');
console.log('Atividade mensal da automação registrada.');

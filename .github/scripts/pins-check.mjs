// Pins check (SEED-05 fix 7): fails on any `uses:` that isn't fixed to a full
// 40-character commit (a local ./ action and a docker:// image with a sha256
// digest also pass), and on any npm install / npm i / npm add / npx in a
// workflow (packages come from a lockfile with checksums, through npm ci).
//   node .github/scripts/pins-check.mjs            checks .github/workflows/*.yml
//   node .github/scripts/pins-check.mjs a.yml ...  checks the named files
import fs from 'node:fs';
import path from 'node:path';

const USES = /^\s*(?:-\s+)?uses:\s*(\S+)(.*)$/;
const COMMIT = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const DOCKER = /^docker:\/\/[^@\s]+@sha256:[0-9a-f]{64}$/;
const NPM = /\bnpm\s+(install|i|add)\b|\bnpx\s/;

export function checkText(text, name = 'workflow') {
  const problems = [];
  text.split('\n').forEach((line, i) => {
    const where = `${name}:${i + 1}`;
    const m = USES.exec(line);
    if (m) {
      const ref = m[1].replace(/^['"]|['"]$/g, '');
      if (!(ref.startsWith('./') || COMMIT.test(ref) || DOCKER.test(ref))) {
        problems.push(`${where}: "uses: ${ref}" is not fixed to a full commit`);
      } else if (COMMIT.test(ref) && !/#\s*\S/.test(m[2])) {
        problems.push(`${where}: "uses: ${ref}" needs the version it stands for as a comment`);
      }
    }
    if (NPM.test(line)) problems.push(`${where}: npm install or npx; use npm ci with a lockfile`);
  });
  return problems;
}

function main(files) {
  const list = files.length
    ? files
    : fs.readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f)).map((f) => path.join('.github/workflows', f));
  const problems = list.flatMap((f) => checkText(fs.readFileSync(f, 'utf8'), f));
  for (const p of problems) console.log('::error::' + p);
  console.log(`Pins check: ${list.length} files, ${problems.length} problems.`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  process.exitCode = main(process.argv.slice(2));
}

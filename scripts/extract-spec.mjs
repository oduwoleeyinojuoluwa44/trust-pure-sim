// Pulls the step table, checklist and walkthroughs out of the saved design page into src/spec.json.
import fs from 'node:fs'; import vm from 'node:vm';
const [,, src, out] = process.argv;
const lines = fs.readFileSync(src, 'utf8').split(/\r?\n/);
const a = lines.findIndex(l => l.startsWith('const ACT=[')), b = lines.findIndex(l => l.startsWith('const $=id'));
const code = lines.slice(a, b).join('\n').replace(/^const (\w+)=/gm, 'var $1=') + '\n;({ACT,WF,KIND,R,MUST,NOT,ALLOW,DEC,SCN})';
const d = vm.runInNewContext(code, Object.create(null), { timeout: 2000 });
const spec = {
  actors: d.ACT.map(a => ({ id: a[0], name: a[1], role: a[2], commands: a[3] })),
  workflows: d.WF.map(w => ({ id: w[0], name: w[1], builder: w[2], summary: w[3] })),
  kinds: d.KIND,
  steps: d.R.map(r => ({ id: r[0], wf: r[1], actor: r[2], builder: r[3], kind: r[4], title: r[5], tool: r[6], trigger: r[7], inputs: r[8], checks: r[9], action: r[10], ref: r[11], next: r[12] })),
  checklist: [...d.MUST, ...d.NOT, ...d.ALLOW].map(c => ({ id: c[0], section: c[1], text: c[2], steps: c[3].split(' '), evidence: c[4] })),
  decisions: d.DEC.map(x => ({ id: x[0], question: x[1], options: x[2], note: x[3], owner: x[4], steps: x[5].split(' '), status: x[6] })),
  scenarios: d.SCN.map((s, i) => ({ n: i + 1, kind: s[0], title: s[1], story: s[2], path: s[3], expect: s[4] })),
};
fs.writeFileSync(out, JSON.stringify(spec, null, 1));
console.log(spec.steps.length, 'steps,', spec.checklist.length, 'checklist rows,', spec.scenarios.length, 'scenarios');

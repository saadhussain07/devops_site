// Run with: node --test tests/labs-engine.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const LabEngine = require('../labs-engine.js');

function play(labId, steps) {
  const s = LabEngine.createSession(labId);
  const results = [];
  for (const step of steps) {
    const cmd = typeof step === 'function' ? step(s) : step;
    results.push({ cmd, ...s.run(cmd) });
  }
  return { s, results };
}
const doneFlags = s => s.progress().map(t => t.done);
const podOf = (s, dep) => s.state.k8s.pods.find(p => p.owner === 'default/' + dep).name;

test('every lab has tasks, hints and an intro', () => {
  assert.equal(LabEngine.LABS.length, 5);
  for (const lab of LabEngine.LABS) {
    assert.ok(lab.intro && lab.title && lab.tasks.length >= 4, lab.id);
    for (const t of lab.tasks) assert.ok(t.title && t.hint, `${lab.id}: ${t.title}`);
  }
});

test('no task starts already complete', () => {
  for (const lab of LabEngine.LABS) {
    const s = LabEngine.createSession(lab.id);
    s.run('pwd');
    assert.deepEqual(doneFlags(s), lab.tasks.map(() => false), lab.id);
  }
});

test('linux-basics: solution completes every task', () => {
  const { s, results } = play('linux-basics', [
    'cd app', 'ls -l', 'grep -c ERROR logs/app.log', 'grep -n ERROR logs/app.log',
    'echo "payment provider timeout" > notes.txt', 'chmod 750 deploy.sh', 'ls -l deploy.sh',
  ]);
  assert.equal(results[2].output, '3');
  assert.match(results[3].output, /^4:.*ERROR/);
  assert.match(results[6].output, /^-rwxr-x--- .* deploy\.sh$/m);
  assert.deepEqual(doneFlags(s), [true, true, true, true, true, true]);
  assert.ok(s.complete());
});

test('linux-basics: wrong mode does not pass', () => {
  const { s } = play('linux-basics', ['cd app', 'chmod 777 deploy.sh']);
  assert.equal(s.progress()[5].done, false);
});

test('git-basics: solution completes every task', () => {
  const { s, results } = play('git-basics', [
    'git init', 'git status', 'git add .', 'git commit -m "Initial commit"',
    'git checkout -b feature', 'echo "<h1>About</h1>" > about.html', 'git add about.html',
    'git commit -m "Add about page"', 'git log --oneline',
  ]);
  assert.match(results[1].output, /Untracked files:[\s\S]*app\.js[\s\S]*index\.html/);
  assert.match(results[3].output, /root-commit/);
  assert.equal(results[8].output.split('\n').length, 2);
  assert.deepEqual(doneFlags(s), [true, true, true, true, true, true]);
});

test('git: switching branches updates the working tree', () => {
  const { s, results } = play('git-basics', [
    'git init', 'git add .', 'git commit -m one', 'git switch -c feature',
    'echo hi > extra.txt', 'git add extra.txt', 'git commit -m two', 'git checkout main', 'ls',
  ]);
  assert.doesNotMatch(results[8].output, /extra\.txt/);
  assert.equal(s.run('git commit -m nothing').error, true);
});

test('docker-basics: solution completes every task', () => {
  const { s, results } = play('docker-basics', [
    'docker pull nginx:alpine', 'docker run -d --name web -p 8080:80 nginx:alpine', 'docker ps',
    'docker logs web', 'docker stop web', 'docker rm web', 'docker ps -a',
  ]);
  assert.match(results[2].output, /0\.0\.0\.0:8080->80\/tcp\s+web/);
  assert.doesNotMatch(results[6].output, /web/);
  assert.deepEqual(doneFlags(s), [true, true, true, true, true, true]);
});

test('docker: realistic errors', () => {
  const s = LabEngine.createSession('docker-basics');
  s.run('docker run -d --name web -p 8080:80 nginx:alpine');
  assert.match(s.run('docker rm web').output, /container is running/);
  assert.match(s.run('docker run -d --name web2 -p 8080:80 nginx').output, /port is already allocated/);
  assert.match(s.run('docker run -d --name web nginx').output, /already in use/);
  assert.match(s.run('docker pull ngnix').output, /pull access denied/);
});

test('k8s-imagepull: pods fail until the image is fixed', () => {
  const s = LabEngine.createSession('k8s-imagepull');
  assert.match(s.run('kubectl get pods').output, /ImagePullBackOff/);
  const pod = podOf(s, 'web');
  assert.match(s.run(`kubectl describe pod ${pod}`).output, /Failed to pull image "ngnix:1\.27"/);
  assert.match(s.run('kubectl rollout status deploy/web').output, /exceeded its progress deadline/);
  assert.equal(s.progress()[3].done, false);
  assert.match(s.run('kubectl set image deploy/web web=nginx:1.27').output, /image updated/);
  assert.match(s.run('kubectl rollout status deploy/web').output, /successfully rolled out/);
  assert.doesNotMatch(s.run('kubectl get pods').output, /BackOff/);
  assert.deepEqual(doneFlags(s), [true, true, true, true]);
});

test('k8s-crashloop: solution completes every task', () => {
  const s = LabEngine.createSession('k8s-crashloop');
  assert.match(s.run('kubectl get pods').output, /CrashLoopBackOff/);
  const pod = podOf(s, 'api');
  assert.match(s.run(`kubectl logs ${pod}`).output, /--previous/);
  assert.match(s.run(`kubectl logs ${pod} --previous`).output, /DATABASE_URL is not set/);
  assert.match(s.run('kubectl rollout history deploy/api').output, /api:1\.0[\s\S]*api:1\.1/);
  assert.match(s.run('kubectl rollout undo deploy/api').output, /rolled back/);
  assert.match(s.run('kubectl scale deploy/api --replicas=3').output, /scaled/);
  assert.match(s.run('kubectl get deploy api').output, /api\s+3\/3/);
  assert.deepEqual(doneFlags(s), [true, true, true, true, true, true]);
});

test('k8s-crashloop: scaling the broken version is not enough', () => {
  const s = LabEngine.createSession('k8s-crashloop');
  s.run('kubectl scale deploy/api --replicas=3');
  s.run('kubectl get deploy');
  assert.equal(s.progress()[5].done, false);
});

test('kubectl: deleting a pod gets it replaced, apply creates deployments', () => {
  const s = LabEngine.createSession('k8s-imagepull');
  s.run('kubectl set image deploy/web web=nginx:1.27');
  const before = podOf(s, 'web');
  assert.match(s.run(`kubectl delete pod ${before}`).output, /replacement/);
  assert.equal(s.state.k8s.pods.filter(p => p.owner === 'default/web').length, 2);
  s.run("echo 'kind: Deployment' > d.yaml");
  s.run("echo 'metadata:' >> d.yaml");
  s.run("echo '  name: cache' >> d.yaml");
  s.run("echo 'spec:' >> d.yaml");
  s.run("echo '  replicas: 2' >> d.yaml");
  s.run("echo '      image: redis:7' >> d.yaml");
  assert.match(s.run('kubectl apply -f d.yaml').output, /deployment\.apps\/cache created/);
  assert.match(s.run('kubectl get deploy cache').output, /cache\s+2\/2/);
});

test('shell: pipes, redirects, && and errors', () => {
  const s = LabEngine.createSession('linux-basics');
  assert.equal(s.run('cat app/logs/app.log | grep ERROR | wc -l').output, '3');
  assert.equal(s.run('grep -o x app/config.yaml').error, false);
  s.run('echo first > a.txt && echo second >> a.txt');
  assert.equal(s.run('cat a.txt').output, 'first\nsecond');
  assert.equal(s.run('cat missing.txt && echo never').output, 'cat: missing.txt: No such file or directory');
  assert.equal(s.run('cat missing.txt').error, true);
  assert.match(s.run('frobnicate').output, /command not found/);
  assert.equal(s.run('clear').clear, true);
  s.run('mkdir -p x/y/z'); s.run('cd x/y/z');
  assert.equal(s.prompt(), 'student@devopshub:~/x/y/z$');
  s.run('cd ../../..');
  assert.match(s.run('awk').output, /command not found/);
  assert.equal(s.run('rm -r ~').error, true);
});

test('tab completion suggests commands, files and pod names', () => {
  const s = LabEngine.createSession('k8s-crashloop');
  assert.deepEqual(s.completions('kub'), ['kubectl']);
  const pod = podOf(s, 'api');
  assert.ok(s.completions('kubectl logs api-').includes(pod));
  const l = LabEngine.createSession('linux-basics');
  assert.deepEqual(l.completions('cat app/lo'), ['app/logs/']);
});

test('sandbox: free terminal has no tasks and a stocked machine', () => {
  const s = LabEngine.createSession('sandbox');
  assert.deepEqual(s.progress(), []);
  assert.equal(s.complete(), false);
  assert.match(s.run('ls').output, /README\.txt/);
  assert.match(s.run('kubectl get deploy').output, /web\s+2\/2[\s\S]*api\s+2\/2/);
  assert.match(s.run('docker images').output, /nginx\s+alpine/);
  assert.ok(LabEngine.SANDBOX.tryThis.length >= 5);
  assert.ok(!LabEngine.LABS.some(l => l.id === 'sandbox'), 'sandbox is not listed as a lab');
});

test('sandbox: every suggested command works', () => {
  const s = LabEngine.createSession('sandbox');
  for (const cmd of LabEngine.SANDBOX.tryThis) {
    const r = s.run(cmd);
    assert.equal(r.error, false, `${cmd} -> ${r.output}`);
  }
});

test('sandbox: replaying history restores the same state', () => {
  const cmds = ['mkdir notes', 'echo hello > notes/a.txt', 'kubectl scale deploy/web --replicas=4', 'docker run -d --name cache redis'];
  const a = LabEngine.createSession('sandbox'); cmds.forEach(c => a.run(c));
  const b = LabEngine.createSession('sandbox'); cmds.forEach(c => b.run(c));
  assert.equal(b.run('cat notes/a.txt').output, 'hello');
  assert.equal(a.run('kubectl get pods').output, b.run('kubectl get pods').output);
  assert.equal(a.run('docker ps').output, b.run('docker ps').output);
});

test('docker build images stay inside their own session', () => {
  const a = LabEngine.createSession('sandbox');
  a.run('cd docker'); a.run('docker build -t mysite:1.0 .');
  assert.equal(a.run('docker run -d --name site mysite:1.0').error, false);
  const b = LabEngine.createSession('sandbox');
  assert.equal(b.run('docker run -d --name site mysite:1.0').error, true);
});

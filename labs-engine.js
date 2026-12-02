/* ============================================================
   DevOps Hub — Terminal Labs engine
   A simulated shell that runs entirely in the browser: a virtual
   filesystem plus small simulators for git, docker and kubectl.
   No real commands are executed anywhere.

   Usage:
     const session = LabEngine.createSession('linux-basics');
     const res = session.run('ls -l');   // { output, error, clear }
     session.progress();                 // [{ title, done }, ...]

   This file has no DOM code, so it also runs in Node for tests.
   ============================================================ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LabEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOME = '/home/student';

  /* ── Small helpers ─────────────────────────────────────────── */
  function hash(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(16).padStart(8, '0');
  }
  const pad = (s, n) => String(s).padEnd(n);
  const SUFFIX = 'abcdefghijklmnopqrstuvwxyz0123456789';

  /* Split a command line into words, honouring quotes. */
  function tokenize(line) {
    const out = []; let cur = ''; let q = null; let has = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === q) q = null; else cur += c; continue; }
      if (c === '"' || c === "'") { q = c; has = true; continue; }
      if (c === ' ' || c === '\t') { if (cur || has) { out.push(cur); cur = ''; has = false; } continue; }
      cur += c;
    }
    if (q) throw new Error('unterminated quote');
    if (cur || has) out.push(cur);
    return out;
  }

  /* Split on an operator (&&, |) outside quotes. */
  function splitOutsideQuotes(line, sep) {
    const parts = []; let cur = ''; let q = null;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === q) q = null; cur += c; continue; }
      if (c === '"' || c === "'") { q = c; cur += c; continue; }
      if (line.startsWith(sep, i) && !(sep === '|' && line[i + 1] === '|')) {
        parts.push(cur); cur = ''; i += sep.length - 1; continue;
      }
      cur += c;
    }
    parts.push(cur);
    return parts;
  }

  /* Parse short/long flags: returns { flags: Set, opts: {}, args: [] } */
  function parseArgs(argv, withValue = []) {
    const flags = new Set(); const opts = {}; const args = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (a.startsWith('--')) {
        const eq = a.indexOf('=');
        if (eq > 0) opts[a.slice(2, eq)] = a.slice(eq + 1);
        else if (withValue.includes(a.slice(2))) opts[a.slice(2)] = argv[++i];
        else flags.add(a.slice(2));
      } else if (a.startsWith('-') && a.length > 1 && !/^-\d/.test(a)) {
        const name = a.slice(1);
        if (withValue.includes(name)) opts[name] = argv[++i];
        else for (const ch of name) flags.add(ch);
      } else args.push(a);
    }
    return { flags, opts, args };
  }

  /* ── Virtual filesystem ────────────────────────────────────── */
  function makeFS(files) {
    const nodes = { '/': { type: 'dir', mode: 0o755 } };
    for (const [p, v] of Object.entries(files || {})) {
      const content = typeof v === 'string' ? v : v.content;
      const mode = typeof v === 'string' ? 0o644 : (v.mode ?? 0o644);
      addParents(nodes, p);
      if (content === null) nodes[p] = { type: 'dir', mode: 0o755 };
      else nodes[p] = { type: 'file', content, mode };
    }
    return nodes;
  }
  function addParents(nodes, p) {
    const parts = p.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      if (!nodes[cur]) nodes[cur] = { type: 'dir', mode: 0o755 };
    }
  }
  function normalize(cwd, p) {
    if (!p || p === '~') return HOME;
    if (p.startsWith('~/')) p = HOME + p.slice(1);
    const parts = (p.startsWith('/') ? p : cwd + '/' + p).split('/');
    const out = [];
    for (const part of parts) {
      if (!part || part === '.') continue;
      if (part === '..') out.pop(); else out.push(part);
    }
    return '/' + out.join('/');
  }
  const parentOf = p => p.slice(0, p.lastIndexOf('/')) || '/';
  const baseOf = p => p.slice(p.lastIndexOf('/') + 1);
  function children(nodes, dir) {
    const pre = dir === '/' ? '/' : dir + '/';
    return Object.keys(nodes)
      .filter(k => k !== dir && k.startsWith(pre) && !k.slice(pre.length).includes('/'))
      .map(k => k.slice(pre.length))
      .sort();
  }
  function modeString(node) {
    const bits = node.mode;
    const t = node.type === 'dir' ? 'd' : '-';
    let s = '';
    for (const shift of [6, 3, 0]) {
      const v = (bits >> shift) & 7;
      s += (v & 4 ? 'r' : '-') + (v & 2 ? 'w' : '-') + (v & 1 ? 'x' : '-');
    }
    return t + s;
  }

  /* ── Image catalogue for docker and kubectl ────────────────── */
  const IMAGES = {
    'nginx': { size: '192MB', logs: ['/docker-entrypoint.sh: Configuration complete; ready for start up', '2026/12/02 09:00:01 [notice] 1#1: start worker processes'] },
    'redis': { size: '117MB', logs: ['1:M 02 Dec 2026 09:00:01.000 * Ready to accept connections tcp'] },
    'postgres': { size: '438MB', logs: ['LOG:  database system is ready to accept connections'] },
    'alpine': { size: '7.8MB', logs: [] },
    'busybox': { size: '4.3MB', logs: [] },
    'ghcr.io/acme/api': { size: '96MB' },
  };
  function imageInfo(ref) {
    const [repo, tag = 'latest'] = splitImage(ref);
    if (repo === 'ghcr.io/acme/api') {
      if (tag === '1.0') return { ok: true, logs: ['Connected to postgres://db:5432/app', 'API listening on :8080'] };
      if (tag === '1.1') return { ok: true, crash: true, logs: ['Loading configuration...', 'Error: required environment variable DATABASE_URL is not set', 'Exiting with code 1'] };
      return { ok: false };
    }
    if (!IMAGES[repo]) return { ok: false };
    return { ok: true, logs: IMAGES[repo].logs };
  }
  function splitImage(ref) {
    const slash = ref.lastIndexOf('/');
    const colon = ref.lastIndexOf(':');
    if (colon > slash) return [ref.slice(0, colon), ref.slice(colon + 1)];
    return [ref, 'latest'];
  }

  /* ── Session ───────────────────────────────────────────────── */
  function createState(setup) {
    const s = {
      fs: makeFS(setup.files),
      cwd: setup.cwd || HOME,
      history: [],
      seq: 0,
      docker: { images: (setup.dockerImages || []).slice(), containers: [], custom: {} },
      k8s: { deployments: {}, pods: [], services: setup.services || {}, events: [] },
      git: {},   // repoPath -> { branch, branches: {name: commitId|null}, commits: {}, staged: {} }
      flags: {},
    };
    // Home and the starting directory always exist, even when a lab defines no files.
    for (const dir of [HOME, s.cwd]) { addParents(s.fs, dir); if (!s.fs[dir]) s.fs[dir] = { type: 'dir', mode: 0o755 }; }
    for (const d of setup.deployments || []) createDeployment(s, d.name, d.image, d.replicas ?? 1, d.namespace || 'default', d.history);
    return s;
  }

  /* ── kubectl simulation ────────────────────────────────────── */
  function rand(s, n) {
    let out = '';
    for (let i = 0; i < n; i++) out += SUFFIX[(hash(String(s.seq++)).charCodeAt(i % 8) + s.seq * 7) % SUFFIX.length];
    return out;
  }
  function createDeployment(s, name, image, replicas, ns, history) {
    const dep = { name, namespace: ns, image, replicas, revisions: [], revision: 0 };
    for (const img of history || []) { dep.revision += 1; dep.revisions.push({ revision: dep.revision, image: img }); }
    dep.revision += 1; dep.revisions.push({ revision: dep.revision, image });
    s.k8s.deployments[ns + '/' + name] = dep;
    reconcile(s, dep);
  }
  function podStatus(image) {
    const info = imageInfo(image);
    if (!info.ok) return { status: 'ImagePullBackOff', ready: false, restarts: 0 };
    if (info.crash) return { status: 'CrashLoopBackOff', ready: false, restarts: 4 };
    return { status: 'Running', ready: true, restarts: 0 };
  }
  function reconcile(s, dep) {
    const hashId = hash(dep.name + dep.image).slice(0, 9).replace(/[^a-z0-9]/g, 'a');
    // remove pods for old template, keep pods matching current template
    s.k8s.pods = s.k8s.pods.filter(p => !(p.owner === dep.namespace + '/' + dep.name && p.template !== hashId));
    let mine = s.k8s.pods.filter(p => p.owner === dep.namespace + '/' + dep.name);
    while (mine.length > dep.replicas) {
      const victim = mine.pop();
      s.k8s.pods = s.k8s.pods.filter(p => p !== victim);
    }
    while (mine.length < dep.replicas) {
      const st = podStatus(dep.image);
      const pod = {
        name: `${dep.name}-${hashId}-${rand(s, 5)}`,
        namespace: dep.namespace, owner: dep.namespace + '/' + dep.name, template: hashId,
        image: dep.image, ...st, age: '12s', node: 'worker-' + (1 + (s.seq % 2)), ip: '10.244.' + (1 + (s.seq % 2)) + '.' + (10 + s.seq),
      };
      s.k8s.pods.push(pod); mine.push(pod);
    }
  }
  function findDeployment(s, ref, ns) {
    const name = ref.replace(/^(deploy|deployment|deployments)\//, '');
    return s.k8s.deployments[ns + '/' + name];
  }

  function kubectl(s, argv) {
    const { flags, opts, args } = parseArgs(argv, ['n', 'namespace', 'o', 'f', 'replicas', 'image', 'to-revision', 'tail']);
    const ns = opts.n || opts.namespace || 'default';
    const allNs = flags.has('A') || flags.has('all-namespaces');
    const [verb, ...rest] = args;
    const inNs = x => allNs || x.namespace === ns;
    const err = msg => ({ output: msg, error: true });

    if (!verb || verb === 'help') return { output: 'Usage: kubectl get|describe|logs|apply|create|scale|set image|rollout|delete ...' };

    if (verb === 'get') {
      let kind = (rest[0] || '').toLowerCase(); const name = rest[1];
      if (kind.includes('/')) [kind] = kind.split('/');
      if (['po', 'pod', 'pods'].includes(kind)) {
        const pods = s.k8s.pods.filter(inNs).filter(p => !name || p.name === name);
        if (name && !pods.length) return err(`Error from server (NotFound): pods "${name}" not found`);
        if (!pods.length) return { output: `No resources found in ${ns} namespace.` };
        const wide = opts.o === 'wide';
        const rows = [['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE'].concat(wide ? ['IP', 'NODE'] : [])]
          .concat(pods.map(p => [p.name, p.ready ? '1/1' : '0/1', p.status, String(p.restarts), p.age].concat(wide ? [p.ip, p.node] : [])));
        return { output: table(rows) };
      }
      if (['deploy', 'deployment', 'deployments'].includes(kind)) {
        const deps = Object.values(s.k8s.deployments).filter(inNs).filter(d => !name || d.name === name);
        if (name && !deps.length) return err(`Error from server (NotFound): deployments.apps "${name}" not found`);
        if (!deps.length) return { output: `No resources found in ${ns} namespace.` };
        const rows = [['NAME', 'READY', 'UP-TO-DATE', 'AVAILABLE', 'AGE']].concat(deps.map(d => {
          const pods = s.k8s.pods.filter(p => p.owner === d.namespace + '/' + d.name);
          const ready = pods.filter(p => p.ready).length;
          return [d.name, `${ready}/${d.replicas}`, String(d.replicas), String(ready), '5m'];
        }));
        return { output: table(rows) };
      }
      if (['svc', 'service', 'services'].includes(kind)) {
        const rows = [['NAME', 'TYPE', 'CLUSTER-IP', 'PORT(S)', 'AGE'], ['kubernetes', 'ClusterIP', '10.96.0.1', '443/TCP', '30d']]
          .concat(Object.entries(s.k8s.services).map(([n, v]) => [n, v.type || 'ClusterIP', v.ip || '10.96.12.40', v.ports || '80/TCP', '5m']));
        return { output: table(rows) };
      }
      if (['no', 'node', 'nodes'].includes(kind)) {
        return { output: table([['NAME', 'STATUS', 'ROLES', 'AGE', 'VERSION'], ['control-plane', 'Ready', 'control-plane', '30d', 'v1.33.1'], ['worker-1', 'Ready', '<none>', '30d', 'v1.33.1'], ['worker-2', 'Ready', '<none>', '30d', 'v1.33.1']]) };
      }
      if (['ns', 'namespace', 'namespaces'].includes(kind)) {
        return { output: table([['NAME', 'STATUS', 'AGE'], ['default', 'Active', '30d'], ['kube-system', 'Active', '30d'], ['monitoring', 'Active', '30d']]) };
      }
      if (['events', 'ev', 'event'].includes(kind)) {
        const rows = [['LAST SEEN', 'TYPE', 'REASON', 'OBJECT', 'MESSAGE']];
        for (const p of s.k8s.pods.filter(inNs)) {
          if (p.status === 'ImagePullBackOff') rows.push(['20s', 'Warning', 'Failed', 'pod/' + p.name, `Failed to pull image "${p.image}": not found`]);
          if (p.status === 'CrashLoopBackOff') rows.push(['15s', 'Warning', 'BackOff', 'pod/' + p.name, 'Back-off restarting failed container']);
          if (p.status === 'Running') rows.push(['1m', 'Normal', 'Started', 'pod/' + p.name, 'Started container']);
        }
        return { output: rows.length > 1 ? table(rows) : `No events found in ${ns} namespace.` };
      }
      if (kind === 'all') {
        return { output: [kubectl(s, ['get', 'pods', '-n', ns]).output, '', kubectl(s, ['get', 'deploy', '-n', ns]).output].join('\n') };
      }
      return err(`error: the server doesn't have a resource type "${rest[0] || ''}"`);
    }

    if (verb === 'describe') {
      let [kind, name] = rest;
      if (kind && kind.includes('/')) [kind, name] = kind.split('/');
      if (['po', 'pod', 'pods'].includes(kind)) {
        const p = s.k8s.pods.find(x => x.name === name && inNs(x));
        if (!p) return err(`Error from server (NotFound): pods "${name || ''}" not found`);
        s.flags.describedPod = p.name; s.flags['described:' + p.status] = true;
        const lines = [
          `Name:         ${p.name}`, `Namespace:    ${p.namespace}`, `Node:         ${p.node}`, `Status:       ${p.ready ? 'Running' : 'Pending'}`, `IP:           ${p.ip}`,
          'Containers:', `  ${p.owner.split('/')[1]}:`, `    Image:          ${p.image}`,
          `    State:          ${p.status === 'Running' ? 'Running' : 'Waiting'}`,
        ];
        if (p.status !== 'Running') lines.push(`      Reason:       ${p.status}`);
        if (p.status === 'CrashLoopBackOff') lines.push('    Last State:     Terminated', '      Reason:       Error', '      Exit Code:    1');
        lines.push(`    Ready:          ${p.ready}`, `    Restart Count:  ${p.restarts}`, 'Events:', '  Type     Reason   Message', '  ----     ------   -------');
        if (p.status === 'ImagePullBackOff') lines.push(`  Normal   Pulling  Pulling image "${p.image}"`, `  Warning  Failed   Failed to pull image "${p.image}": rpc error: ${splitImage(p.image)[0]}: not found`, '  Warning  Failed   Error: ErrImagePull', `  Normal   BackOff  Back-off pulling image "${p.image}"`);
        else if (p.status === 'CrashLoopBackOff') lines.push(`  Normal   Pulled   Container image "${p.image}" already present on machine`, '  Normal   Started  Started container', '  Warning  BackOff  Back-off restarting failed container');
        else lines.push(`  Normal   Pulled   Successfully pulled image "${p.image}"`, '  Normal   Started  Started container');
        return { output: lines.join('\n') };
      }
      if (['deploy', 'deployment', 'deployments'].includes(kind)) {
        const d = findDeployment(s, name || '', ns);
        if (!d) return err(`Error from server (NotFound): deployments.apps "${name || ''}" not found`);
        return { output: [`Name:               ${d.name}`, `Namespace:          ${d.namespace}`, `Replicas:           ${d.replicas} desired`, 'Pod Template:', '  Containers:', `   ${d.name}:`, `    Image:        ${d.image}`, `Annotations:        deployment.kubernetes.io/revision: ${d.revision}`].join('\n') };
      }
      return err(`error: the server doesn't have a resource type "${kind || ''}"`);
    }

    if (verb === 'logs') {
      const name = rest[0];
      const p = s.k8s.pods.find(x => x.name === name && inNs(x));
      if (!p) return err(`Error from server (NotFound): pods "${name || ''}" not found`);
      const info = imageInfo(p.image);
      if (p.status === 'ImagePullBackOff') return err(`Error from server (BadRequest): container "${p.owner.split('/')[1]}" in pod "${p.name}" is waiting to start: trying and failing to pull image`);
      if (p.status === 'CrashLoopBackOff') {
        s.flags.readLogs = true;
        if (flags.has('p') || flags.has('previous')) { s.flags.readPreviousLogs = true; return { output: info.logs.join('\n') }; }
        return { output: info.logs.slice(0, 1).join('\n') + '\n(container restarting — try --previous to see why the last one crashed)' };
      }
      s.flags.readLogs = true;
      return { output: (info.logs || []).join('\n') };
    }

    if (verb === 'apply' || verb === 'create' && opts.f) {
      const file = opts.f;
      if (!file) return err('error: must specify one of -f and -k');
      const path = normalize(s.cwd, file);
      const node = s.fs[path];
      if (!node || node.type !== 'file') return err(`error: the path "${file}" does not exist`);
      const kind = (node.content.match(/^kind:\s*(\S+)/m) || [])[1];
      const name = (node.content.match(/^\s{2}name:\s*(\S+)/m) || [])[1];
      const image = (node.content.match(/image:\s*(\S+)/) || [])[1];
      const replicas = Number((node.content.match(/replicas:\s*(\d+)/) || [])[1] || 1);
      if (kind !== 'Deployment' || !name || !image) return err('error: this lab only supports Deployment manifests with metadata.name and an image');
      const existing = findDeployment(s, name, ns);
      if (existing) { setImage(existing, image); existing.replicas = replicas; reconcile(s, existing); return { output: `deployment.apps/${name} configured` }; }
      createDeployment(s, name, image, replicas, ns);
      return { output: `deployment.apps/${name} created` };
    }

    if (verb === 'create') {
      if (rest[0] === 'deployment' || rest[0] === 'deploy') {
        const name = rest[1];
        if (!name || !opts.image) return err('error: required flag(s) "image" not set\nUsage: kubectl create deployment NAME --image=image [--replicas=N]');
        if (findDeployment(s, name, ns)) return err(`error: failed to create deployment: deployments.apps "${name}" already exists`);
        createDeployment(s, name, opts.image, Number(opts.replicas || 1), ns);
        return { output: `deployment.apps/${name} created` };
      }
      if (rest[0] === 'namespace' || rest[0] === 'ns') return { output: `namespace/${rest[1]} created` };
      return err('error: this lab supports: kubectl create deployment NAME --image=IMAGE');
    }

    if (verb === 'scale') {
      const d = findDeployment(s, rest[0] || '', ns);
      if (!d) return err(`Error from server (NotFound): deployments.apps "${(rest[0] || '').replace(/^deploy(ment)?\//, '')}" not found`);
      if (opts.replicas === undefined || isNaN(Number(opts.replicas))) return err('error: required flag(s) "replicas" not set');
      d.replicas = Number(opts.replicas); reconcile(s, d);
      return { output: `deployment.apps/${d.name} scaled` };
    }

    if (verb === 'set' && rest[0] === 'image') {
      const d = findDeployment(s, rest[1] || '', ns);
      if (!d) return err(`Error from server (NotFound): deployments.apps "${(rest[1] || '').replace(/^deploy(ment)?\//, '')}" not found`);
      const assign = rest[2] || '';
      const eq = assign.indexOf('=');
      if (eq < 1) return err('error: expected CONTAINER=IMAGE, e.g. kubectl set image deploy/' + d.name + ' ' + d.name + '=nginx:1.27');
      const container = assign.slice(0, eq);
      if (container !== d.name && container !== '*') return err(`error: unable to find container named "${container}" (this deployment's container is "${d.name}")`);
      setImage(d, assign.slice(eq + 1)); reconcile(s, d);
      return { output: `deployment.apps/${d.name} image updated` };
    }

    if (verb === 'rollout') {
      const [action, ref] = rest;
      const d = findDeployment(s, ref || '', ns);
      if (!d) return err(`Error from server (NotFound): deployments.apps "${(ref || '').replace(/^deploy(ment)?\//, '')}" not found`);
      if (action === 'status') {
        const pods = s.k8s.pods.filter(p => p.owner === d.namespace + '/' + d.name);
        const ready = pods.filter(p => p.ready).length;
        if (ready === d.replicas) return { output: `deployment "${d.name}" successfully rolled out` };
        return { output: `Waiting for deployment "${d.name}" rollout to finish: ${ready} of ${d.replicas} updated replicas are available...\nerror: deployment "${d.name}" exceeded its progress deadline`, error: true };
      }
      if (action === 'history') {
        return { output: `deployment.apps/${d.name}\nREVISION  CHANGE-CAUSE\n` + d.revisions.map(r => `${pad(r.revision, 10)}image=${r.image}`).join('\n') };
      }
      if (action === 'undo') {
        let target;
        if (opts['to-revision']) target = d.revisions.find(r => r.revision === Number(opts['to-revision']));
        else target = d.revisions[d.revisions.length - 2];
        if (!target) return err(`error: no rollout history found for deployment "${d.name}"`);
        setImage(d, target.image); reconcile(s, d);
        s.flags.rolledBack = true;
        return { output: `deployment.apps/${d.name} rolled back` };
      }
      if (action === 'restart') { s.k8s.pods = s.k8s.pods.filter(p => p.owner !== d.namespace + '/' + d.name); reconcile(s, d); return { output: `deployment.apps/${d.name} restarted` }; }
      return err('error: expected rollout status|history|undo|restart');
    }

    if (verb === 'delete') {
      let [kind, name] = rest;
      if (kind && kind.includes('/')) [kind, name] = kind.split('/');
      if (['po', 'pod', 'pods'].includes(kind)) {
        const p = s.k8s.pods.find(x => x.name === name && inNs(x));
        if (!p) return err(`Error from server (NotFound): pods "${name || ''}" not found`);
        s.k8s.pods = s.k8s.pods.filter(x => x !== p);
        const d = s.k8s.deployments[p.owner]; if (d) reconcile(s, d);
        return { output: `pod "${p.name}" deleted` + (d ? '\n(the Deployment immediately creates a replacement pod)' : '') };
      }
      if (['deploy', 'deployment', 'deployments'].includes(kind)) {
        const d = findDeployment(s, name || '', ns);
        if (!d) return err(`Error from server (NotFound): deployments.apps "${name || ''}" not found`);
        delete s.k8s.deployments[d.namespace + '/' + d.name];
        s.k8s.pods = s.k8s.pods.filter(p => p.owner !== d.namespace + '/' + d.name);
        return { output: `deployment.apps "${d.name}" deleted` };
      }
      return err('error: this lab supports deleting pods and deployments');
    }

    if (verb === 'exec') return err('error: kubectl exec is not available in this simulator. Use kubectl logs and describe instead.');
    if (verb === 'version') return { output: 'Client Version: v1.33.1\nServer Version: v1.33.1' };
    if (verb === 'cluster-info') return { output: 'Kubernetes control plane is running at https://127.0.0.1:6443' };
    return err(`error: unknown command "${verb}" for "kubectl"`);
  }
  function setImage(d, image) {
    if (d.image === image) return;
    d.image = image; d.revision += 1;
    d.revisions.push({ revision: d.revision, image });
    if (d.revisions.length > 10) d.revisions.shift();
  }
  function table(rows) {
    const widths = rows[0].map((_, i) => Math.max(...rows.map(r => String(r[i] ?? '').length)) + 3);
    return rows.map(r => r.map((c, i) => i === r.length - 1 ? c : pad(c, widths[i])).join('')).join('\n');
  }

  /* ── docker simulation ─────────────────────────────────────── */
  function docker(s, argv) {
    const [verb, ...rest] = argv;
    const err = msg => ({ output: msg, error: true });
    const D = s.docker;
    // images built with docker build exist only in this session
    const findC = ref => D.containers.find(c => c.name === ref || c.id.startsWith(ref));
    const normRef = r => r.includes(':') && r.lastIndexOf(':') > r.lastIndexOf('/') ? r : r + ':latest';
    // images built with docker build exist only in this session
    const info = ref => D.custom[splitImage(normRef(ref))[0]] || imageInfo(ref);

    if (!verb || verb === 'help' || verb === '--help') return { output: 'Usage: docker pull|images|run|ps|logs|stop|start|rm|rmi|build ...' };
    if (verb === 'version' || verb === '--version') return { output: 'Docker version 28.1.1, build simulated' };

    if (verb === 'pull') {
      const ref = rest[0];
      if (!ref) return err('"docker pull" requires exactly 1 argument.');
      if (!info(ref).ok) return err(`Error response from daemon: pull access denied for ${splitImage(ref)[0]}, repository does not exist or may require 'docker login'`);
      const r = normRef(ref);
      if (!D.images.includes(r)) D.images.push(r);
      return { output: `${splitImage(r)[1]}: Pulling from ${splitImage(r)[0]}\nDigest: sha256:${hash(r)}${hash(r + 'x')}\nStatus: Downloaded newer image for ${r}` };
    }
    if (verb === 'images' || (verb === 'image' && rest[0] === 'ls')) {
      const rows = [['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE']].concat(D.images.map(r => {
        const [repo, tag] = splitImage(r);
        return [repo, tag, hash(r).slice(0, 12).padEnd(12, '0'), '2 weeks ago', (IMAGES[repo] || D.custom[repo] || { size: '64MB' }).size];
      }));
      return { output: table(rows) };
    }
    if (verb === 'run') {
      const { flags, opts, args } = parseArgs(rest, ['name', 'p', 'publish', 'e', 'env']);
      const ref = args[0];
      if (!ref) return err('"docker run" requires at least 1 argument.');
      if (!info(ref).ok) return err(`Unable to find image '${normRef(ref)}' locally\ndocker: Error response from daemon: pull access denied for ${splitImage(ref)[0]}, repository does not exist`);
      let out = '';
      const r = normRef(ref);
      if (!D.images.includes(r)) { D.images.push(r); out += `Unable to find image '${r}' locally\n${splitImage(r)[1]}: Pulling from ${splitImage(r)[0]}\nStatus: Downloaded newer image for ${r}\n`; }
      const name = opts.name || ['brave', 'calm', 'eager', 'happy'][D.containers.length % 4] + '_' + ['turing', 'hopper', 'lovelace', 'knuth'][(D.containers.length + 1) % 4];
      if (findC(name)) return err(`docker: Error response from daemon: Conflict. The container name "/${name}" is already in use.`);
      const port = opts.p || opts.publish;
      if (port && D.containers.some(c => c.running && c.port && c.port.split(':')[0] === port.split(':')[0])) return err(`docker: Error response from daemon: Bind for 0.0.0.0:${port.split(':')[0]} failed: port is already allocated.`);
      const short = ['alpine', 'busybox'].includes(splitImage(r)[0]) && !flags.has('d');
      const c = { id: hash(name + s.seq++) + hash(name), name, image: r, port, running: !short, detached: flags.has('d'), logs: info(r).logs || [] };
      D.containers.push(c);
      if (flags.has('d')) return { output: out + c.id };
      return { output: out + (c.logs.join('\n') || '(container exited)') + (c.running ? '\n(this simulator keeps the container running; add -d to run it in the background like you would on a real machine)' : '') };
    }
    if (verb === 'ps' || (verb === 'container' && rest[0] === 'ls')) {
      const all = rest.includes('-a') || rest.includes('--all');
      const list = D.containers.filter(c => all || c.running);
      const rows = [['CONTAINER ID', 'IMAGE', 'STATUS', 'PORTS', 'NAMES']].concat(list.map(c => [
        c.id.slice(0, 12), c.image, c.running ? 'Up 2 minutes' : 'Exited (0) 1 minute ago',
        c.port ? `0.0.0.0:${c.port.split(':')[0]}->${c.port.split(':')[1]}/tcp` : '', c.name]));
      return { output: table(rows) };
    }
    if (verb === 'logs') {
      const c = findC(rest.filter(a => !a.startsWith('-'))[0] || '');
      if (!c) return err(`Error response from daemon: No such container: ${rest[0] || ''}`);
      s.flags['dockerLogs:' + c.name] = true;
      return { output: c.logs.join('\n') };
    }
    if (verb === 'stop' || verb === 'kill') {
      if (!rest.length) return err(`"docker ${verb}" requires at least 1 argument.`);
      const out = [];
      for (const ref of rest) { const c = findC(ref); if (!c) return err(`Error response from daemon: No such container: ${ref}`); c.running = false; out.push(ref); }
      return { output: out.join('\n') };
    }
    if (verb === 'start') {
      const c = findC(rest[0] || ''); if (!c) return err(`Error response from daemon: No such container: ${rest[0] || ''}`);
      c.running = true; return { output: rest[0] };
    }
    if (verb === 'rm') {
      const force = rest.includes('-f') || rest.includes('--force');
      const refs = rest.filter(a => !a.startsWith('-'));
      if (!refs.length) return err('"docker rm" requires at least 1 argument.');
      const out = [];
      for (const ref of refs) {
        const c = findC(ref);
        if (!c) return err(`Error response from daemon: No such container: ${ref}`);
        if (c.running && !force) return err(`Error response from daemon: cannot remove container "/${c.name}": container is running: stop the container before removing or force remove`);
        D.containers = D.containers.filter(x => x !== c); out.push(ref);
      }
      return { output: out.join('\n') };
    }
    if (verb === 'rmi') {
      const r = normRef(rest[0] || '');
      if (!D.images.includes(r)) return err(`Error response from daemon: No such image: ${rest[0] || ''}`);
      if (D.containers.some(c => c.image === r)) return err(`Error response from daemon: conflict: unable to remove repository reference "${rest[0]}" - container is using its referenced image`);
      D.images = D.images.filter(x => x !== r); return { output: `Untagged: ${r}` };
    }
    if (verb === 'build') {
      const { opts, args } = parseArgs(rest, ['t', 'tag', 'f']);
      const tag = opts.t || opts.tag;
      const ctx = normalize(s.cwd, args[0] || '.');
      const df = s.fs[ctx + '/Dockerfile'];
      if (!df) return err('ERROR: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory');
      if (!tag) return err('this lab expects a tag: docker build -t NAME:TAG .');
      const steps = df.content.split('\n').filter(l => l.trim() && !l.trim().startsWith('#'));
      const base = (steps[0] || '').replace(/^FROM\s+/i, '').split(/\s/)[0];
      if (!/^FROM\s/i.test(steps[0] || '') || !info(base).ok) return err(`ERROR: failed to solve: ${base || 'FROM'}: base image not found (try FROM nginx:alpine)`);
      D.images.push(normRef(tag));
      D.custom[splitImage(normRef(tag))[0]] = { ok: true, size: '45MB', logs: ['Custom image built from your Dockerfile', 'Server started'] };
      return { output: steps.map((l, i) => `#${i + 1} [${i + 1}/${steps.length}] ${l}`).join('\n') + `\n#${steps.length + 1} naming to docker.io/library/${normRef(tag)} done` };
    }
    if (verb === 'exec') return err('docker exec is not available in this simulator; use docker logs instead.');
    return err(`docker: '${verb}' is not a docker command in this simulator.\nTry: pull, images, run, ps, logs, stop, start, rm, rmi, build`);
  }

  /* ── git simulation ────────────────────────────────────────── */
  function repoRoot(s) {
    let p = s.cwd;
    while (true) { if (s.git[p]) return p; if (p === '/') return null; p = parentOf(p); }
  }
  function snapshot(s, root) {
    const snap = {};
    for (const [p, n] of Object.entries(s.fs)) if (n.type === 'file' && (p.startsWith(root + '/'))) snap[p.slice(root.length + 1)] = n.content;
    return snap;
  }
  function git(s, argv) {
    const [verb, ...rest] = argv;
    const err = msg => ({ output: msg, error: true });
    if (!verb || verb === 'help' || verb === '--help') return { output: 'usage: git init|status|add|commit|log|branch|checkout|switch|diff' };
    if (verb === 'version' || verb === '--version') return { output: 'git version 2.47.1' };
    if (verb === 'init') {
      const root = s.cwd;
      if (s.git[root]) return { output: `Reinitialized existing Git repository in ${root}/.git/` };
      s.git[root] = { branch: 'main', branches: { main: null }, commits: {}, staged: null };
      s.fs[root + '/.git'] = { type: 'dir', mode: 0o755 };
      return { output: `Initialized empty Git repository in ${root}/.git/` };
    }
    if (verb === 'config') return { output: '' };
    const root = repoRoot(s);
    if (!root) return err('fatal: not a git repository (or any of the parent directories): .git');
    const R = s.git[root];
    const head = R.branches[R.branch];
    const headSnap = head ? R.commits[head].snap : {};
    const work = snapshot(s, root);
    const index = R.staged || { ...headSnap };

    if (verb === 'status') {
      const staged = []; const modified = []; const untracked = [];
      for (const f of new Set([...Object.keys(index), ...Object.keys(headSnap)])) {
        if (!(f in headSnap) && f in index) staged.push('new file:   ' + f);
        else if (f in headSnap && !(f in index)) staged.push('deleted:    ' + f);
        else if (index[f] !== headSnap[f]) staged.push('modified:   ' + f);
      }
      for (const f of Object.keys(work).sort()) {
        if (!(f in index)) untracked.push(f);
        else if (work[f] !== index[f]) modified.push('modified:   ' + f);
      }
      const out = [`On branch ${R.branch}`];
      if (!head) out.push('', 'No commits yet');
      if (staged.length) out.push('', 'Changes to be committed:', ...staged.map(x => '\t' + x));
      if (modified.length) out.push('', 'Changes not staged for commit:', ...modified.map(x => '\t' + x));
      if (untracked.length) out.push('', 'Untracked files:', '  (use "git add <file>..." to include in what will be committed)', ...untracked.map(x => '\t' + x));
      if (!staged.length && !modified.length && !untracked.length) out.push('nothing to commit, working tree clean');
      return { output: out.join('\n') };
    }
    if (verb === 'add') {
      if (!rest.length) return err('Nothing specified, nothing added.');
      const next = { ...index };
      for (const a of rest) {
        if (a === '.' || a === '-A' || a === '--all') { for (const [f, c] of Object.entries(work)) next[f] = c; continue; }
        const abs = normalize(s.cwd, a); const rel = abs.slice(root.length + 1);
        if (!(rel in work)) return err(`fatal: pathspec '${a}' did not match any files`);
        next[rel] = work[rel];
      }
      R.staged = next;
      return { output: '' };
    }
    if (verb === 'commit') {
      const { opts, flags } = parseArgs(rest, ['m']);
      if (!opts.m) return err('error: this lab needs a message: git commit -m "your message"');
      let idx = index;
      if (flags.has('a')) { idx = { ...index }; for (const f of Object.keys(idx)) if (f in work) idx[f] = work[f]; }
      if (JSON.stringify(idx) === JSON.stringify(headSnap)) return err(`On branch ${R.branch}\nnothing to commit (use "git add" to track files)`);
      const id = hash(opts.m + JSON.stringify(idx) + s.seq++).slice(0, 7);
      R.commits[id] = { id, msg: opts.m, parent: head, snap: { ...idx }, branch: R.branch };
      R.branches[R.branch] = id; R.staged = null;
      const n = Object.keys(idx).filter(f => idx[f] !== headSnap[f]).length;
      return { output: `[${R.branch}${head ? '' : ' (root-commit)'} ${id}] ${opts.m}\n ${n} file${n === 1 ? '' : 's'} changed` };
    }
    if (verb === 'log') {
      if (!head) return err(`fatal: your current branch '${R.branch}' does not have any commits yet`);
      const out = []; let c = head;
      const oneline = rest.includes('--oneline');
      while (c) {
        const C = R.commits[c];
        out.push(oneline ? `${C.id} ${C.msg}` : `commit ${C.id}${hash(C.msg)}${hash(C.id)}\nAuthor: Student <student@devopshub.dev>\n\n    ${C.msg}\n`);
        c = C.parent;
      }
      return { output: out.join('\n').trimEnd() };
    }
    if (verb === 'branch') {
      const name = rest.find(a => !a.startsWith('-'));
      if (!name) return { output: Object.keys(R.branches).sort().map(b => (b === R.branch ? '* ' : '  ') + b).join('\n') };
      if (!head) return err(`fatal: not a valid object name: '${R.branch}'`);
      if (name in R.branches) return err(`fatal: a branch named '${name}' already exists`);
      R.branches[name] = head; return { output: '' };
    }
    if (verb === 'checkout' || verb === 'switch') {
      const create = rest.includes('-b') || rest.includes('-c');
      const name = rest.find(a => !a.startsWith('-'));
      if (!name) return err(`error: you must specify a branch`);
      if (create) {
        if (name in R.branches) return err(`fatal: a branch named '${name}' already exists`);
        if (!head) return err(`fatal: you need at least one commit before creating a branch in this lab`);
        R.branches[name] = head;
      } else if (!(name in R.branches)) return err(`error: pathspec '${name}' did not match any branch known to git`);
      const target = R.branches[name];
      // update working tree to target snapshot (tracked files only)
      const tSnap = target ? R.commits[target].snap : {};
      for (const f of Object.keys(headSnap)) if (!(f in tSnap)) delete s.fs[root + '/' + f];
      for (const [f, c] of Object.entries(tSnap)) { addParents(s.fs, root + '/' + f); s.fs[root + '/' + f] = { type: 'file', content: c, mode: 0o644 }; }
      R.branch = name; R.staged = null;
      return { output: create ? `Switched to a new branch '${name}'` : `Switched to branch '${name}'` };
    }
    if (verb === 'diff') {
      const out = [];
      for (const [f, c] of Object.entries(work)) if (f in index && index[f] !== c) out.push(`diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n` + c.split('\n').map(l => '+' + l).join('\n'));
      return { output: out.join('\n') };
    }
    return err(`git: '${verb}' is not a git command in this simulator.`);
  }

  /* ── Shell built-ins ───────────────────────────────────────── */
  const HELP = `Available commands
  Files:   pwd  ls [-la]  cd  cat  head  tail  less  touch  mkdir [-p]  rm [-r]  cp  mv  chmod  find
  Text:    echo  grep [-inv c]  wc [-l]  sort  uniq [-c]   (pipes | and redirects > >> work)
  System:  whoami  hostname  uname  date  df -h  free -h  ps  uptime  clear  history  help
  Tools:   git  docker  kubectl
Tips: ↑/↓ for history, Tab to complete, Ctrl+L to clear.`;

  function runSimple(s, argv, stdin) {
    const [cmd, ...a] = argv;
    const err = msg => ({ output: msg, error: true });
    const fs = s.fs;
    const readFile = (p, name) => {
      const abs = normalize(s.cwd, p); const n = fs[abs];
      if (!n) return { e: `${name}: ${p}: No such file or directory` };
      if (n.type === 'dir') return { e: `${name}: ${p}: Is a directory` };
      return { c: n.content, abs };
    };
    switch (cmd) {
      case 'help': return { output: HELP };
      case 'pwd': return { output: s.cwd };
      case 'whoami': return { output: 'student' };
      case 'hostname': return { output: 'devopshub-lab' };
      case 'uname': return { output: a.includes('-a') ? 'Linux devopshub-lab 6.8.0-lab #1 SMP x86_64 GNU/Linux' : 'Linux' };
      case 'date': return { output: 'Wed Dec  2 09:00:00 UTC 2026' };
      case 'uptime': return { output: ' 09:00:00 up 3 days,  2:14,  1 user,  load average: 0.42, 0.37, 0.31' };
      case 'df': return { output: 'Filesystem      Size  Used Avail Use% Mounted on\n/dev/sda1        40G   31G  7.2G  82% /\ntmpfs           2.0G     0  2.0G   0% /dev/shm' };
      case 'free': return { output: '               total        used        free      shared  buff/cache   available\nMem:           3.8Gi       2.1Gi       312Mi        12Mi       1.4Gi       1.5Gi\nSwap:          1.0Gi       0.0Ki       1.0Gi' };
      case 'ps': return { output: '    PID TTY          TIME CMD\n      1 ?        00:00:02 systemd\n    842 ?        00:01:13 nginx\n   1310 pts/0    00:00:00 bash\n   1422 pts/0    00:00:00 ps' };
      case 'history': return { output: s.history.map((h, i) => `${String(i + 1).padStart(5)}  ${h}`).join('\n') };
      case 'clear': return { output: '', clear: true };
      case 'echo': return { output: a.join(' ') };
      case 'cd': {
        const target = normalize(s.cwd, a[0] || '~');
        if (!fs[target]) return err(`cd: ${a[0]}: No such file or directory`);
        if (fs[target].type !== 'dir') return err(`cd: ${a[0]}: Not a directory`);
        s.cwd = target; return { output: '' };
      }
      case 'ls': {
        const { flags, args } = parseArgs(a);
        const targets = args.length ? args : ['.'];
        const out = [];
        for (const t of targets) {
          const abs = normalize(s.cwd, t); const n = fs[abs];
          if (!n) return err(`ls: cannot access '${t}': No such file or directory`);
          let names = n.type === 'dir' ? children(fs, abs) : [baseOf(abs)];
          if (!flags.has('a')) names = names.filter(x => !x.startsWith('.'));
          else if (n.type === 'dir') names = ['.', '..', ...names];
          if (targets.length > 1) out.push(t + ':');
          if (flags.has('l')) {
            const lines = names.map(name => {
              const p = name === '.' ? abs : name === '..' ? parentOf(abs) : (n.type === 'dir' ? (abs === '/' ? '' : abs) + '/' + name : abs);
              const node = fs[p] || { type: 'dir', mode: 0o755 };
              const size = node.type === 'file' ? node.content.length : 4096;
              return `${modeString(node)} 1 student student ${String(size).padStart(5)} Dec  2 09:00 ${name}`;
            });
            out.push(`total ${names.length * 4}`, ...lines);
          } else out.push(names.map(x => (fs[(abs === '/' ? '' : abs) + '/' + x] || {}).type === 'dir' ? x + '/' : x).join('  '));
        }
        return { output: out.join('\n') };
      }
      case 'cat': case 'less': case 'more': {
        if (!a.length) return { output: stdin ?? '' };
        const out = [];
        for (const p of a) { const r = readFile(p, cmd); if (r.e) return err(r.e); out.push(r.c); }
        return { output: out.join('\n') };
      }
      case 'head': case 'tail': {
        const { opts, args } = parseArgs(a, ['n']);
        let n = Number(opts.n ?? 10);
        const numFlag = a.find(x => /^-\d+$/.test(x)); if (numFlag) n = Number(numFlag.slice(1));
        const files = args.filter(x => !/^-\d+$/.test(x));
        let text = stdin ?? '';
        if (files.length) { const r = readFile(files[0], cmd); if (r.e) return err(r.e); text = r.c; }
        const lines = text.split('\n');
        return { output: (cmd === 'head' ? lines.slice(0, n) : lines.slice(-n)).join('\n') };
      }
      case 'grep': {
        const { flags, args } = parseArgs(a);
        const [pattern, ...files] = args;
        if (pattern === undefined) return err('Usage: grep [-i] [-n] [-v] [-c] PATTERN [FILE]');
        let re;
        try { re = new RegExp(pattern, flags.has('i') ? 'i' : ''); } catch (e) { return err(`grep: invalid pattern: ${pattern}`); }
        const sources = files.length ? files.map(f => { const r = readFile(f, 'grep'); return r.e ? { e: r.e } : { name: f, text: r.c }; }) : [{ name: '(stdin)', text: stdin ?? '' }];
        const out = []; let count = 0;
        for (const src of sources) {
          if (src.e) return err(src.e);
          src.text.split('\n').forEach((line, i) => {
            const hit = re.test(line) !== flags.has('v');
            if (!hit) return;
            count++;
            if (!flags.has('c')) out.push((files.length > 1 ? src.name + ':' : '') + (flags.has('n') ? `${i + 1}:` : '') + line);
          });
        }
        s.flags.lastGrep = { pattern, files: files.map(f => normalize(s.cwd, f)), count: flags.has('c') };
        return { output: flags.has('c') ? String(count) : out.join('\n'), exit: count ? 0 : 1 };
      }
      case 'wc': {
        const { flags, args } = parseArgs(a);
        let text = stdin ?? ''; let name = '';
        if (args.length) { const r = readFile(args[0], 'wc'); if (r.e) return err(r.e); text = r.c; name = ' ' + args[0]; }
        const lines = text === '' ? 0 : text.split('\n').length;
        if (flags.has('l')) return { output: `${lines}${name}` };
        return { output: `${lines} ${text.split(/\s+/).filter(Boolean).length} ${text.length}${name}` };
      }
      case 'sort': {
        let text = stdin ?? '';
        const files = a.filter(x => !x.startsWith('-'));
        if (files.length) { const r = readFile(files[0], 'sort'); if (r.e) return err(r.e); text = r.c; }
        let lines = text.split('\n').filter(l => l !== '');
        lines.sort(a.includes('-n') ? (x, y) => parseFloat(x) - parseFloat(y) : undefined);
        if (a.includes('-r')) lines.reverse();
        return { output: lines.join('\n') };
      }
      case 'uniq': {
        const lines = (stdin ?? '').split('\n'); const out = [];
        for (const l of lines) { if (out.length && out[out.length - 1].l === l) out[out.length - 1].n++; else out.push({ l, n: 1 }); }
        return { output: out.filter(x => x.l !== '').map(x => a.includes('-c') ? `${String(x.n).padStart(7)} ${x.l}` : x.l).join('\n') };
      }
      case 'touch': {
        if (!a.length) return err('touch: missing file operand');
        for (const p of a) {
          const abs = normalize(s.cwd, p);
          if (!fs[parentOf(abs)]) return err(`touch: cannot touch '${p}': No such file or directory`);
          if (!fs[abs]) fs[abs] = { type: 'file', content: '', mode: 0o644 };
        }
        return { output: '' };
      }
      case 'mkdir': {
        const { flags, args } = parseArgs(a);
        if (!args.length) return err('mkdir: missing operand');
        for (const p of args) {
          const abs = normalize(s.cwd, p);
          if (fs[abs]) { if (!flags.has('p')) return err(`mkdir: cannot create directory '${p}': File exists`); continue; }
          if (!fs[parentOf(abs)] && !flags.has('p')) return err(`mkdir: cannot create directory '${p}': No such file or directory`);
          addParents(fs, abs); fs[abs] = { type: 'dir', mode: 0o755 };
        }
        return { output: '' };
      }
      case 'rm': {
        const { flags, args } = parseArgs(a);
        if (!args.length) return err('rm: missing operand');
        for (const p of args) {
          const abs = normalize(s.cwd, p); const n = fs[abs];
          if (!n) { if (flags.has('f')) continue; return err(`rm: cannot remove '${p}': No such file or directory`); }
          if (abs === '/' || abs === HOME) return err(`rm: refusing to remove '${p}' in this lab`);
          if (n.type === 'dir' && !flags.has('r') && !flags.has('R')) return err(`rm: cannot remove '${p}': Is a directory`);
          for (const k of Object.keys(fs)) if (k === abs || k.startsWith(abs + '/')) delete fs[k];
        }
        return { output: '' };
      }
      case 'cp': case 'mv': {
        const args = a.filter(x => !x.startsWith('-'));
        if (args.length !== 2) return err(`${cmd}: expected SOURCE DEST`);
        const src = normalize(s.cwd, args[0]); let dst = normalize(s.cwd, args[1]);
        if (!fs[src]) return err(`${cmd}: cannot stat '${args[0]}': No such file or directory`);
        if (fs[src].type === 'dir') return err(`${cmd}: directories are not supported in this lab`);
        if (fs[dst] && fs[dst].type === 'dir') dst = dst + '/' + baseOf(src);
        if (!fs[parentOf(dst)]) return err(`${cmd}: cannot create '${args[1]}': No such file or directory`);
        fs[dst] = { ...fs[src] };
        if (cmd === 'mv') delete fs[src];
        return { output: '' };
      }
      case 'chmod': {
        const [mode, ...files] = a;
        if (!mode || !files.length) return err('chmod: usage: chmod MODE FILE (e.g. chmod 750 deploy.sh or chmod +x run.sh)');
        for (const p of files) {
          const abs = normalize(s.cwd, p); const n = fs[abs];
          if (!n) return err(`chmod: cannot access '${p}': No such file or directory`);
          if (/^[0-7]{3}$/.test(mode)) n.mode = parseInt(mode, 8);
          else if (mode === '+x' || mode === 'a+x') n.mode |= 0o111;
          else if (mode === 'u+x') n.mode |= 0o100;
          else if (mode === '-x' || mode === 'a-x') n.mode &= ~0o111;
          else return err(`chmod: this lab supports numeric modes (750) and +x / -x`);
        }
        return { output: '' };
      }
      case 'find': {
        const dirArg = a[0] && !a[0].startsWith('-') ? a[0] : '.';
        const nameIdx = a.indexOf('-name');
        const pattern = nameIdx >= 0 ? a[nameIdx + 1] : null;
        const re = pattern ? new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$') : null;
        const abs = normalize(s.cwd, dirArg);
        if (!fs[abs]) return err(`find: '${dirArg}': No such file or directory`);
        const out = Object.keys(fs).filter(k => (k === abs || k.startsWith(abs === '/' ? '/' : abs + '/')) && (!re || re.test(baseOf(k)))).sort()
          .map(k => dirArg === '.' ? '.' + k.slice(abs.length) : k);
        return { output: out.join('\n') };
      }
      case 'git': return git(s, a);
      case 'docker': return docker(s, a);
      case 'kubectl': case 'k': return kubectl(s, a);
      case 'sudo': return err('sudo: not needed in this lab — you already have the permissions you need.');
      case 'ssh': case 'vim': case 'vi': case 'nano': case 'top': case 'htop':
        return err(`${cmd}: interactive programs aren't available in this browser lab. Use echo "text" > file to write files.`);
      default:
        return err(`${cmd}: command not found. Type "help" to see available commands.`);
    }
  }

  /* Run one pipeline: cmd1 | cmd2 ... with optional > / >> redirect at the end. */
  function runPipeline(s, segment) {
    const pieces = splitOutsideQuotes(segment, '|');
    let stdin; let last = { output: '' };
    for (let i = 0; i < pieces.length; i++) {
      let argv;
      try { argv = tokenize(pieces[i].trim()); } catch (e) { return { output: 'bash: syntax error: ' + e.message, error: true }; }
      let redirect = null;
      const ri = argv.findIndex(t => t === '>' || t === '>>');
      if (ri >= 0) { redirect = { mode: argv[ri], file: argv[ri + 1] }; argv = argv.slice(0, ri); }
      else {
        const glued = argv.findIndex(t => /^>>?\S/.test(t));
        if (glued >= 0) { const t = argv[glued]; const m = t.startsWith('>>') ? '>>' : '>'; redirect = { mode: m, file: t.slice(m.length) }; argv = argv.slice(0, glued); }
      }
      if (!argv.length) return { output: 'bash: syntax error near unexpected token', error: true };
      last = runSimple(s, argv, stdin);
      if (last.error) return last;
      if (redirect) {
        if (!redirect.file) return { output: 'bash: syntax error near unexpected token `newline\'', error: true };
        const abs = normalize(s.cwd, redirect.file);
        if (!s.fs[parentOf(abs)]) return { output: `bash: ${redirect.file}: No such file or directory`, error: true };
        if (s.fs[abs] && s.fs[abs].type === 'dir') return { output: `bash: ${redirect.file}: Is a directory`, error: true };
        const prev = redirect.mode === '>>' && s.fs[abs] ? s.fs[abs].content : '';
        const content = prev ? prev + '\n' + last.output : last.output;
        s.fs[abs] = { type: 'file', content, mode: s.fs[abs] ? s.fs[abs].mode : 0o644 };
        last = { output: '' };
      }
      stdin = last.output;
    }
    return last;
  }

  /* ── Labs ──────────────────────────────────────────────────── */
  const APP_LOG = [
    '2026-12-02 08:58:01 INFO  api started on :8080',
    '2026-12-02 08:58:14 INFO  GET /health 200 3ms',
    '2026-12-02 08:59:02 WARN  slow query on orders table (812ms)',
    '2026-12-02 08:59:40 ERROR payment provider timeout after 5000ms',
    '2026-12-02 09:00:03 INFO  GET /orders 200 41ms',
    '2026-12-02 09:00:21 ERROR payment provider timeout after 5000ms',
    '2026-12-02 09:00:58 INFO  GET /health 200 2ms',
    '2026-12-02 09:01:12 ERROR database connection reset by peer',
    '2026-12-02 09:01:30 WARN  retrying request to payment provider',
    '2026-12-02 09:02:05 INFO  GET /orders 200 38ms',
  ].join('\n');

  const fileText = (s, p) => (s.fs[p] && s.fs[p].type === 'file') ? s.fs[p].content : null;
  const usedCmd = (s, re) => s.history.some(h => re.test(h));

  const LABS = [
    {
      id: 'linux-basics',
      title: 'Linux: Navigate, Read Logs, Fix Permissions',
      level: 'Beginner', minutes: 10, icon: '🐧',
      intro: 'Your API is throwing errors. Find its log file, count the errors, save a note about the cause, and make the deploy script executable for its owner and group only.',
      setup: {
        files: {
          [HOME + '/README.txt']: 'Welcome to the Linux lab!\nThe app lives in ~/app. Logs are in ~/app/logs.',
          [HOME + '/app/deploy.sh']: { content: '#!/usr/bin/env bash\nset -euo pipefail\necho "Deploying api..."', mode: 0o644 },
          [HOME + '/app/config.yaml']: 'port: 8080\npayment_timeout_ms: 5000\ndatabase_url: postgres://db:5432/app',
          [HOME + '/app/logs/app.log']: APP_LOG,
        },
      },
      tasks: [
        { title: 'Go into the app directory', hint: 'cd app   (then run pwd to check where you are)', check: s => s.cwd === HOME + '/app' || usedCmd(s, /^cd\s+(~\/|\/home\/student\/)?app\/?$/) },
        { title: 'List the files in app/ with permissions (long format)', hint: 'ls -l', check: s => usedCmd(s, /^ls\s+(-[a-zA-Z]*l[a-zA-Z]*)/) },
        { title: 'Count the ERROR lines in logs/app.log', hint: 'grep -c ERROR logs/app.log   (answer: 3)', check: s => s.history.some(h => /grep\b/.test(h) && /ERROR/.test(h) && /app\.log/.test(h) && (/\s-[a-z]*c/.test(h) || /\|\s*wc\s+-l/.test(h))) },
        { title: 'Show only the ERROR lines, with line numbers', hint: 'grep -n ERROR logs/app.log', check: s => s.history.some(h => /grep\b/.test(h) && /ERROR/.test(h) && /app\.log/.test(h) && /\s-[a-z]*n/.test(h)) },
        { title: 'Save a note: create notes.txt in app/ containing the word "timeout"', hint: 'echo "payment provider timeout" > notes.txt', check: s => /timeout/i.test(fileText(s, HOME + '/app/notes.txt') || '') },
        { title: 'Make deploy.sh executable by owner and group only (750)', hint: 'chmod 750 deploy.sh   then check with ls -l', check: s => s.fs[HOME + '/app/deploy.sh'] && s.fs[HOME + '/app/deploy.sh'].mode === 0o750 },
      ],
    },
    {
      id: 'git-basics',
      title: 'Git: Your First Repository and Branch',
      level: 'Beginner', minutes: 10, icon: '🌿',
      intro: 'Put a small project under version control: initialise a repository, make your first commit, then add a feature on its own branch.',
      setup: {
        cwd: HOME + '/project',
        files: {
          [HOME + '/project/index.html']: '<h1>Hello DevOps</h1>',
          [HOME + '/project/app.js']: 'console.log("hello");',
        },
      },
      tasks: [
        { title: 'Initialise a Git repository in ~/project', hint: 'git init', check: s => !!s.git[HOME + '/project'] },
        { title: 'Check the status: which files are untracked?', hint: 'git status', check: s => usedCmd(s, /^git\s+status/) && !!s.git[HOME + '/project'] },
        { title: 'Stage both files and make your first commit', hint: 'git add .   then   git commit -m "Initial commit"', check: s => { const R = s.git[HOME + '/project']; return !!(R && Object.keys(R.commits).length >= 1); } },
        { title: 'Create and switch to a branch called "feature"', hint: 'git checkout -b feature   (or git switch -c feature)', check: s => { const R = s.git[HOME + '/project']; return !!(R && R.branch === 'feature'); } },
        { title: 'On the feature branch, add a file about.html and commit it', hint: 'echo "<h1>About</h1>" > about.html   then   git add about.html   and   git commit -m "Add about page"', check: s => { const R = s.git[HOME + '/project']; if (!R || !R.branches.feature) return false; const c = R.commits[R.branches.feature]; return !!(c && 'about.html' in c.snap); } },
        { title: 'View the history in one line per commit', hint: 'git log --oneline', check: s => usedCmd(s, /^git\s+log\b/) && Object.keys((s.git[HOME + '/project'] || { commits: {} }).commits).length >= 2 },
      ],
    },
    {
      id: 'docker-basics',
      title: 'Docker: Pull, Run and Inspect a Container',
      level: 'Beginner', minutes: 10, icon: '🐳',
      intro: 'Run an nginx web server in a container, publish it on port 8080, check its logs, then clean up properly.',
      setup: { files: { [HOME + '/README.txt']: 'Docker lab: run nginx as a container called "web".' } },
      tasks: [
        { title: 'Pull the nginx:alpine image', hint: 'docker pull nginx:alpine', check: s => s.docker.images.includes('nginx:alpine') },
        { title: 'Run it in the background, named "web", with port 8080 mapped to 80', hint: 'docker run -d --name web -p 8080:80 nginx:alpine', check: s => s.docker.containers.some(c => c.name === 'web' && c.port === '8080:80' && c.detached) },
        { title: 'List running containers', hint: 'docker ps', check: s => usedCmd(s, /^docker\s+(ps|container\s+ls)/) && s.docker.containers.some(c => c.name === 'web') },
        { title: "Read the web container's logs", hint: 'docker logs web', check: s => !!s.flags['dockerLogs:web'] },
        { title: 'Stop the web container', hint: 'docker stop web', check: s => s.docker.containers.some(c => c.name === 'web' && !c.running) || usedCmd(s, /^docker\s+(stop|kill)\s+web\b/) },
        { title: 'Remove the web container (it should no longer appear in docker ps -a)', hint: 'docker rm web', check: s => usedCmd(s, /^docker\s+(run|stop)/) && !s.docker.containers.some(c => c.name === 'web') && usedCmd(s, /^docker\s+rm\s/) },
      ],
    },
    {
      id: 'k8s-imagepull',
      title: 'Kubernetes: Fix an ImagePullBackOff',
      level: 'Intermediate', minutes: 10, icon: '☸️',
      intro: 'The "web" deployment was just released and none of its pods start. Investigate like an on-call engineer, find the cause, fix it and confirm the rollout.',
      setup: {
        deployments: [{ name: 'web', image: 'ngnix:1.27', replicas: 2, history: ['nginx:1.26'] }],
        services: { web: { ports: '80/TCP' } },
      },
      tasks: [
        { title: 'List the pods. What status do they show?', hint: 'kubectl get pods', check: s => usedCmd(s, /^(kubectl|k)\s+get\s+(po|pod|pods)\b/) },
        { title: 'Describe one of the failing pods and read its Events', hint: 'kubectl describe pod <pod-name>   (copy a name from kubectl get pods; Tab completes it)', check: s => !!s.flags['described:ImagePullBackOff'] },
        { title: 'Fix the image name (it has a typo) to nginx:1.27', hint: 'kubectl set image deploy/web web=nginx:1.27', check: s => { const d = s.k8s.deployments['default/web']; return !!(d && d.image === 'nginx:1.27'); } },
        { title: 'Confirm the rollout succeeded', hint: 'kubectl rollout status deploy/web', check: s => usedCmd(s, /rollout\s+status/) && s.k8s.pods.filter(p => p.owner === 'default/web').every(p => p.ready) && s.k8s.deployments['default/web'] && s.k8s.deployments['default/web'].image === 'nginx:1.27' },
      ],
    },
    {
      id: 'k8s-crashloop',
      title: 'Kubernetes: CrashLoopBackOff, Rollback and Scale',
      level: 'Intermediate', minutes: 15, icon: '🚑',
      intro: 'Version 1.1 of the "api" deployment was released and its pods keep restarting. Find out why from the logs, roll back to the last working version, then scale up for the evening traffic.',
      setup: {
        deployments: [{ name: 'api', image: 'ghcr.io/acme/api:1.1', replicas: 2, history: ['ghcr.io/acme/api:1.0'] }],
        services: { api: { ports: '8080/TCP' } },
      },
      tasks: [
        { title: 'Find the failing pods', hint: 'kubectl get pods', check: s => usedCmd(s, /^(kubectl|k)\s+get\s+(po|pod|pods)\b/) },
        { title: 'Read the logs of the crashed container to find the cause', hint: 'kubectl logs <pod-name> --previous', check: s => !!s.flags.readPreviousLogs },
        { title: 'Check the rollout history of the api deployment', hint: 'kubectl rollout history deploy/api', check: s => usedCmd(s, /rollout\s+history/) },
        { title: 'Roll back to the previous working version', hint: 'kubectl rollout undo deploy/api', check: s => { const d = s.k8s.deployments['default/api']; return !!(d && d.image === 'ghcr.io/acme/api:1.0'); } },
        { title: 'Scale the api deployment to 3 replicas', hint: 'kubectl scale deploy/api --replicas=3', check: s => { const d = s.k8s.deployments['default/api']; return !!(d && d.replicas === 3); } },
        { title: 'Verify: all 3 api pods are Running and ready', hint: 'kubectl get deploy api   (READY should be 3/3)', check: s => { const d = s.k8s.deployments['default/api']; const pods = s.k8s.pods.filter(p => p.owner === 'default/api'); return !!(d && d.replicas === 3 && pods.length === 3 && pods.every(p => p.ready) && usedCmd(s, /get\s+(deploy|deployment|deployments|po|pod|pods)/)); } },
      ],
    },
  ];

  /* Free practice: no tasks, just a well-stocked machine to explore. */
  const SANDBOX = {
    id: 'sandbox',
    title: 'Free Terminal',
    level: 'Any level', minutes: 0, icon: '💻',
    intro: 'No tasks and no checks: practise any command you like. Your session is saved in this browser until you reset it.',
    setup: {
      files: {
        [HOME + '/README.txt']: 'Welcome to the free practice terminal!\n\nThings to explore:\n  ~/app       a small web app with logs and a deploy script\n  ~/project   a folder ready for git init\n  ~/k8s       Kubernetes manifests you can kubectl apply\n  ~/docker    a Dockerfile you can docker build\n\nThe cluster already runs two deployments (web, api).\nType help to see every supported command.',
        [HOME + '/app/deploy.sh']: { content: '#!/usr/bin/env bash\nset -euo pipefail\necho "Deploying api..."', mode: 0o644 },
        [HOME + '/app/config.yaml']: 'port: 8080\npayment_timeout_ms: 5000\ndatabase_url: postgres://db:5432/app',
        [HOME + '/app/logs/app.log']: APP_LOG,
        [HOME + '/app/logs/access.log']: [
          '10.0.0.5 - - [02/Dec/2026:09:00:01] "GET /health HTTP/1.1" 200 2',
          '10.0.0.9 - - [02/Dec/2026:09:00:03] "GET /orders HTTP/1.1" 200 812',
          '10.0.0.5 - - [02/Dec/2026:09:00:04] "POST /orders HTTP/1.1" 500 41',
          '10.0.0.7 - - [02/Dec/2026:09:00:06] "GET /orders HTTP/1.1" 200 790',
          '10.0.0.9 - - [02/Dec/2026:09:00:09] "GET /health HTTP/1.1" 200 2',
          '10.0.0.5 - - [02/Dec/2026:09:00:11] "POST /orders HTTP/1.1" 500 39',
        ].join('\n'),
        [HOME + '/project/index.html']: '<h1>Hello DevOps</h1>',
        [HOME + '/project/app.js']: 'console.log("hello");',
        [HOME + '/k8s/cache.yaml']: 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: cache\nspec:\n  replicas: 2\n  template:\n    spec:\n      containers:\n        - name: cache\n          image: redis:7',
        [HOME + '/docker/Dockerfile']: 'FROM nginx:alpine\nCOPY index.html /usr/share/nginx/html/index.html\nEXPOSE 80',
        [HOME + '/docker/index.html']: '<h1>Built with docker build</h1>',
      },
      dockerImages: ['nginx:alpine', 'redis:latest'],
      deployments: [
        { name: 'web', image: 'nginx:1.27', replicas: 2, history: ['nginx:1.26'] },
        { name: 'api', image: 'ghcr.io/acme/api:1.0', replicas: 2 },
      ],
      services: { web: { ports: '80/TCP' }, api: { ports: '8080/TCP' } },
    },
    tasks: [],
    tryThis: [
      'cat README.txt',
      'grep 500 app/logs/access.log | wc -l',
      'kubectl get pods -o wide',
      'kubectl set image deploy/web web=ngnix:1.27',
      'kubectl rollout undo deploy/web',
      'kubectl apply -f k8s/cache.yaml',
      'cd docker && docker build -t mysite:1.0 .',
      'docker run -d --name site -p 8080:80 mysite:1.0',
      'cd ~/project && git init && git add . && git commit -m "first"',
    ],
  };

  /* ── Public API ────────────────────────────────────────────── */
  function createSession(labId) {
    const lab = labId === SANDBOX.id ? SANDBOX : LABS.find(l => l.id === labId);
    if (!lab) throw new Error('Unknown lab: ' + labId);
    const s = createState(lab.setup);
    const done = lab.tasks.map(() => false);

    function evaluate() {
      lab.tasks.forEach((t, i) => { if (!done[i]) { try { done[i] = !!t.check(s); } catch (e) { done[i] = false; } } });
    }

    return {
      lab,
      state: s,
      prompt() {
        const dir = s.cwd === HOME ? '~' : s.cwd.startsWith(HOME + '/') ? '~' + s.cwd.slice(HOME.length) : s.cwd;
        return `student@devopshub:${dir}$`;
      },
      run(line) {
        const trimmed = line.trim();
        if (!trimmed) return { output: '' };
        s.history.push(trimmed);
        let res = { output: '' }; const outputs = [];
        for (const part of splitOutsideQuotes(trimmed, '&&')) {
          res = runPipeline(s, part.trim());
          if (res.clear) { outputs.length = 0; }
          if (res.output) outputs.push(res.output);
          if (res.error) break;
        }
        evaluate();
        return { output: outputs.join('\n'), error: !!res.error, clear: !!res.clear };
      },
      progress() { return lab.tasks.map((t, i) => ({ title: t.title, hint: t.hint, done: done[i] })); },
      complete() { return done.length > 0 && done.every(Boolean); },
      completions(partial) {
        const words = partial.split(/\s+/);
        const cur = words[words.length - 1] || '';
        const cmds = ['help', 'pwd', 'ls', 'cd', 'cat', 'head', 'tail', 'less', 'touch', 'mkdir', 'rm', 'cp', 'mv', 'chmod', 'find', 'echo', 'grep', 'wc', 'sort', 'uniq', 'whoami', 'hostname', 'uname', 'date', 'df', 'free', 'ps', 'uptime', 'clear', 'history', 'git', 'docker', 'kubectl'];
        if (words.length === 1) return cmds.filter(c => c.startsWith(cur));
        // pod names, deployment names, then files
        const pool = [];
        if (/^(kubectl|k)\b/.test(words[0])) {
          pool.push(...s.k8s.pods.map(p => p.name), ...Object.values(s.k8s.deployments).map(d => 'deploy/' + d.name));
          if (words.length === 2) pool.push('get', 'describe', 'logs', 'apply', 'create', 'scale', 'set', 'rollout', 'delete');
        }
        if (words[0] === 'docker') {
          pool.push(...s.docker.containers.map(c => c.name));
          if (words.length === 2) pool.push('pull', 'images', 'run', 'ps', 'logs', 'stop', 'start', 'rm', 'rmi', 'build');
        }
        if (words[0] === 'git' && words.length === 2) pool.push('init', 'status', 'add', 'commit', 'log', 'branch', 'checkout', 'switch', 'diff');
        const slash = cur.lastIndexOf('/');
        const dirPart = slash >= 0 ? cur.slice(0, slash + 1) : '';
        const dirAbs = normalize(s.cwd, dirPart || '.');
        if (s.fs[dirAbs] && s.fs[dirAbs].type === 'dir') pool.push(...children(s.fs, dirAbs).map(n => dirPart + n + ((s.fs[(dirAbs === '/' ? '' : dirAbs) + '/' + n] || {}).type === 'dir' ? '/' : '')));
        return [...new Set(pool)].filter(x => x.startsWith(cur));
      },
    };
  }

  const meta = ({ id, title, level, minutes, icon, intro, tasks }) => ({ id, title, level, minutes, icon, intro, tasks: tasks.map(t => ({ title: t.title, hint: t.hint })) });
  return { LABS: LABS.map(meta), SANDBOX: { ...meta(SANDBOX), tryThis: SANDBOX.tryThis }, createSession };
});

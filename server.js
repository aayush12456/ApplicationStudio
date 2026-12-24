const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT) || 4100;
const SAFE_MAX_WORKERS = Math.max(2, Math.floor(os.cpus().length / 2));
const DAEMON_IDLE_TIMEOUT_MS = 300000; // 5 minutes: fast repeat builds, auto-frees RAM when idle
const PROJECTS_FILE = path.join(__dirname, 'projects.json');
const LAST_BUILDS_FILE = path.join(__dirname, 'last-builds.json');
const INDEX_HTML = path.join(__dirname, 'public', 'index.html');

const MAX_LOG_LINES = 5000;
const ALLOWED_BUILD_TYPES = new Set(['debug', 'release']);
const ALLOWED_FORMATS = new Set(['apk', 'aab']);

const state = {
  running: false,
  activeJob: null,
  stoppingJobId: null,
  lastEnvSignature: null,
  queue: [],
  history: [],
  logs: [],
  nextJobId: 1,
};

const sseClients = new Set();
let activeProcess = null;

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

const ANSI_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\)|\([A-Z])/g;

function stripAnsi(text) {
  return String(text).replace(ANSI_REGEX, '');
}

function appendLog(stream, text) {
  const timestamp = new Date().toLocaleTimeString('en-GB', { hour12: false });
  const cleanText = stripAnsi(text);
  const entry = { stream, text: cleanText, timestamp };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_LINES) {
    state.logs.splice(0, state.logs.length - MAX_LOG_LINES);
  }
  broadcast('log', entry);
}

function getPublicStatus() {
  return {
    running: state.running,
    activeJob: state.activeJob,
    queue: state.queue,
    history: state.history.slice(0, 12),
  };
}

function emitStatus() {
  broadcast('status', getPublicStatus());
}

function readBlockBody(source, blockName) {
  const regex = new RegExp(`${blockName}\\s*\\{`);
  const match = regex.exec(source);
  if (!match) return null;

  let depth = 0;
  const start = match.index + match[0].length;
  for (let i = match.index; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i);
    }
  }
  return null;
}

function readAndroidMeta(projectCfg) {
  const androidDir = projectCfg.androidDir || path.join(projectCfg.projectPath, 'android');
  const buildGradlePath = path.join(androidDir, 'app', 'build.gradle');
  const stringsXmlPath = path.join(androidDir, 'app', 'src', 'main', 'res', 'values', 'strings.xml');
  const appJsonPath = path.join(projectCfg.projectPath, 'app.json');

  let name = projectCfg.name || 'Android App';
  let defaultPackage = '';
  let versionCode = 1;
  let versionName = '1.0.0';

  if (fs.existsSync(appJsonPath)) {
    try {
      const appJson = JSON.parse(fs.readFileSync(appJsonPath, 'utf8'));
      if (!projectCfg.name && appJson?.expo?.name) name = appJson.expo.name;
      if (appJson?.expo?.version) versionName = appJson.expo.version;
      if (appJson?.expo?.android?.package) defaultPackage = appJson.expo.android.package;
    } catch {
      // ignore invalid app.json
    }
  }

  if (fs.existsSync(stringsXmlPath)) {
    try {
      const xml = fs.readFileSync(stringsXmlPath, 'utf8');
      const m = xml.match(/<string\s+name="app_name"[^>]*>([^<]+)<\/string>/);
      if (!projectCfg.name && m) name = m[1].trim();
    } catch {
      // ignore
    }
  }

  if (fs.existsSync(buildGradlePath)) {
    try {
      const gradle = fs.readFileSync(buildGradlePath, 'utf8');
      const defaultConfig = readBlockBody(gradle, 'defaultConfig');
      if (defaultConfig) {
        const pkg = defaultConfig.match(/applicationId\s+['"]([^'"]+)['"]/);
        const vc = defaultConfig.match(/versionCode\s+(\d+)/);
        const vn = defaultConfig.match(/versionName\s+['"]([^'"]+)['"]/);
        if (pkg) defaultPackage = pkg[1];
        if (vc) versionCode = Number(vc[1]);
        if (vn) versionName = vn[1];
      }
    } catch {
      // ignore
    }
  }

  return { androidDir, name, defaultPackage, versionCode, versionName };
}

function loadProjectsConfig() {
  if (!fs.existsSync(PROJECTS_FILE)) return [];
  const parsed = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8'));
  const list = Array.isArray(parsed.projects) ? parsed.projects : [];
  return list.filter((p) => p && typeof p.id === 'string' && typeof p.projectPath === 'string');
}

function getResolvedProjects() {
  const configs = loadProjectsConfig();
  return configs.map((cfg) => {
    const meta = readAndroidMeta(cfg);
    const iconPath = cfg.iconPath || path.join(cfg.projectPath, 'assets', 'icon.png');
    const debugCfg = cfg.debug || {};
    const releaseCfg = cfg.release || {};

    return {
      id: cfg.id,
      name: meta.name,
      projectPath: cfg.projectPath,
      androidDir: meta.androidDir,
      architectures: typeof cfg.architectures === 'string' ? cfg.architectures.trim() : '',
      versionCode: typeof cfg.versionCode === 'number' ? cfg.versionCode : meta.versionCode,
      versionName: cfg.versionName || meta.versionName,
      hasIcon: fs.existsSync(iconPath),
      iconPath,
      debug: {
        packageName: debugCfg.packageName || meta.defaultPackage,
        apkTask: debugCfg.apkTask || 'assembleDebug',
        aabTask: debugCfg.aabTask || 'bundleDebug',
        env: debugCfg.env && typeof debugCfg.env === 'object' ? debugCfg.env : {},
      },
      release: {
        packageName: releaseCfg.packageName || meta.defaultPackage,
        apkTask: releaseCfg.apkTask || 'assembleRelease',
        aabTask: releaseCfg.aabTask || 'bundleRelease',
        env: releaseCfg.env && typeof releaseCfg.env === 'object' ? releaseCfg.env : {},
      },
    };
  });
}

function formatDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readLastBuilds() {
  if (!fs.existsSync(LAST_BUILDS_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(LAST_BUILDS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function recordLastBuild(projectId, androidDir, outputs, builtAtMs) {
  if (!outputs || outputs.length === 0) return;
  const outputsDir = path.join(androidDir, 'app', 'build', 'outputs');
  const map = readLastBuilds();
  if (!map[projectId] || typeof map[projectId] !== 'object') {
    map[projectId] = {};
  }
  for (const file of outputs) {
    const relPath = path.relative(outputsDir, file.path).replace(/\\/g, '/');
    const isArm64 = relPath.toLowerCase().includes('arm64-v8a');
    map[projectId][relPath] = isArm64 ? builtAtMs : builtAtMs - 1;
  }
  try {
    fs.writeFileSync(LAST_BUILDS_FILE, JSON.stringify(map, null, 2), 'utf8');
  } catch {
    // ignore write failure
  }
}

function listProjectArtifacts(projectId, androidDir) {
  const outputsDir = path.join(androidDir, 'app', 'build', 'outputs');
  const roots = [path.join(outputsDir, 'apk'), path.join(outputsDir, 'bundle')];
  const recorded = readLastBuilds()[projectId] || {};
  const artifacts = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.apk') && !lower.endsWith('.aab')) continue;
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const relPath = path.relative(outputsDir, fullPath).replace(/\\/g, '/');
        const lowerRel = relPath.toLowerCase();
        const recordedMs = typeof recorded[relPath] === 'number' ? recorded[relPath] : 0;
        const effectiveMs = Math.max(stat.mtimeMs, recordedMs);
        const mtime = new Date(effectiveMs);
        artifacts.push({
          name: entry.name,
          relativePath: relPath,
          format: lower.endsWith('.aab') ? 'aab' : 'apk',
          buildType: lowerRel.includes('release') ? 'release' : 'debug',
          sizeBytes: stat.size,
          mtimeMs: effectiveMs,
          dateKey: formatDateKey(mtime),
          dateLabel: mtime.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }),
          timeLabel: mtime.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }),
        });
      }
    }
  }

  for (const root of roots) {
    if (fs.existsSync(root)) walk(root);
  }

  artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return artifacts;
}

function toPublicProject(p) {
  const artifacts = listProjectArtifacts(p.id, p.androidDir);
  return {
    id: p.id,
    name: p.name,
    versionCode: p.versionCode,
    versionName: p.versionName,
    hasIcon: p.hasIcon,
    debug: p.debug,
    release: p.release,
    lastArtifact: artifacts.length > 0 ? artifacts[0] : null,
  };
}

function findGeneratedOutputs(androidDir, task, format) {
  const ext = format === 'aab' ? '.aab' : '.apk';
  const baseDir =
    format === 'aab'
      ? path.join(androidDir, 'app', 'build', 'outputs', 'bundle')
      : path.join(androidDir, 'app', 'build', 'outputs', 'apk');

  if (!fs.existsSync(baseDir)) return [];

  const lowerTask = task.toLowerCase();
  const flavorTypeKey = lowerTask.replace(/^(assemble|bundle)/, '');
  const found = [];

  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name.toLowerCase().endsWith(ext)) {
        const relNormalized = path.relative(baseDir, fullPath).toLowerCase().replace(/[\\/]/g, '');
        if (!flavorTypeKey || relNormalized.includes(flavorTypeKey)) {
          try {
            const stat = fs.statSync(fullPath);
            found.push({ name: entry.name, path: fullPath, sizeBytes: stat.size });
          } catch {
            // ignore
          }
        }
      }
    }
  }

  walk(baseDir);
  return found;
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

function stopGradleDaemon(androidDir) {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const cmd = isWin ? 'cmd.exe' : './gradlew';
    const args = isWin ? ['/c', 'gradlew.bat', '--stop'] : ['--stop'];
    const proc = spawn(cmd, args, {
      cwd: androidDir,
      windowsHide: true,
      stdio: 'ignore',
    });
    proc.on('close', () => resolve());
    proc.on('error', () => resolve());
  });
}

function buildGradleArgs(task, architectures) {
  const args = [
    task,
    '--daemon',
    '--console=plain',
    '--build-cache',
    '--parallel',
    '--configure-on-demand',
    `--max-workers=${SAFE_MAX_WORKERS}`,
    '--priority=low',
    `-Dorg.gradle.daemon.idletimeout=${DAEMON_IDLE_TIMEOUT_MS}`,
  ];
  if (architectures) {
    args.push(`-PreactNativeArchitectures=${architectures}`);
  }
  return args;
}

function launchGradleProcess(publicJob, internal) {
  const isWin = process.platform === 'win32';
  const command = isWin ? 'cmd.exe' : './gradlew';
  const gradleArgs = buildGradleArgs(publicJob.task, internal.architectures);
  const args = isWin ? ['/c', 'gradlew.bat', ...gradleArgs] : gradleArgs;

  const envSummary = Object.entries(internal.env)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ');
  const archNote = internal.architectures ? ` | ABIs: ${internal.architectures}` : '';
  appendLog('meta', `Starting build #${publicJob.id}: ${publicJob.projectName} · gradlew ${publicJob.task} (workers=${SAFE_MAX_WORKERS}, low-priority, cache${archNote})`);
  appendLog('meta', `Package: ${publicJob.packageName}${envSummary ? ' | ' + envSummary : ''}`);

  const child = spawn(command, args, {
    cwd: internal.androidDir,
    env: {
      ...process.env,
      NO_COLOR: '1',
      FORCE_COLOR: '0',
      ...internal.env,
    },
    windowsHide: true,
  });
  activeProcess = child;

  let stdoutBuffer = '';
  let stderrBuffer = '';

  const flushLines = (stream, chunk, isFinal = false) => {
    const combined = (stream === 'stdout' ? stdoutBuffer : stderrBuffer) + chunk;
    const lines = combined.split(/\r?\n/);
    const remainder = isFinal ? '' : lines.pop();
    if (stream === 'stdout') stdoutBuffer = remainder;
    else stderrBuffer = remainder;

    for (const line of lines) {
      if (line.length > 0 || !isFinal) {
        appendLog(stream, line);
      }
    }
  };

  child.stdout.on('data', (data) => flushLines('stdout', data.toString()));
  child.stderr.on('data', (data) => flushLines('stderr', data.toString()));

  child.on('error', (err) => {
    if (state.activeJob && state.activeJob.id === publicJob.id) {
      appendLog('stderr', `Failed to start Gradle process: ${err.message}`);
      finishJob(internal, 'failed', 1);
    }
  });

  child.on('close', (code) => {
    flushLines('stdout', '', true);
    flushLines('stderr', '', true);
    if (!state.activeJob || state.activeJob.id !== publicJob.id) return;

    if (state.stoppingJobId === publicJob.id) {
      finishJob(internal, 'stopped', code);
    } else {
      finishJob(internal, code === 0 ? 'success' : 'failed', code);
    }
  });
}

function processQueue() {
  if (state.running || state.queue.length === 0) return;

  const job = state.queue.shift();
  const internal = job._internal;
  const publicJob = { ...job };
  delete publicJob._internal;

  const envSignature = JSON.stringify({
    androidDir: internal.androidDir,
    env: internal.env,
  });

  state.running = true;
  state.stoppingJobId = null;
  state.activeJob = {
    ...publicJob,
    status: 'running',
    startedAt: new Date().toISOString(),
  };
  emitStatus();

  const needsDaemonReset = state.lastEnvSignature && state.lastEnvSignature !== envSignature;
  state.lastEnvSignature = envSignature;

  if (needsDaemonReset) {
    appendLog('meta', 'Environment URL changed — restarting Gradle daemon for clean config...');
    stopGradleDaemon(internal.androidDir).then(() => {
      if (state.stoppingJobId === publicJob.id) {
        finishJob(internal, 'stopped', 1);
        return;
      }
      launchGradleProcess(publicJob, internal);
    });
  } else {
    launchGradleProcess(publicJob, internal);
  }
}

function finishJob(internal, status, exitCode) {
  const current = state.activeJob;
  activeProcess = null;
  state.stoppingJobId = null;

  const outputs =
    status === 'success'
      ? findGeneratedOutputs(internal.androidDir, current.task, current.format)
      : [];

  const finishedJob = {
    ...current,
    status,
    exitCode,
    finishedAt: new Date().toISOString(),
    outputs,
  };

  state.history.unshift(finishedJob);
  if (state.history.length > 20) state.history.pop();
  state.activeJob = null;
  state.running = false;

  if (status === 'success') {
    recordLastBuild(current.projectId, internal.androidDir, outputs, Date.now());
    appendLog('success', `BUILD SUCCESSFUL: ${current.projectName} · ${current.task} (exit code 0)`);
    for (const file of outputs) {
      const sizeMb = (file.sizeBytes / (1024 * 1024)).toFixed(2);
      appendLog('meta', `Generated: ${file.path} (${sizeMb} MB)`);
    }
  } else if (status === 'stopped') {
    appendLog('meta', `BUILD CLOSED/STOPPED: ${current.projectName} · ${current.task}`);
  } else {
    appendLog('stderr', `BUILD FAILED: ${current.projectName} · ${current.task} (exit code ${exitCode})`);
  }

  emitStatus();
  processQueue();
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 64) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/') {
    if (!fs.existsSync(INDEX_HTML)) {
      res.writeHead(404);
      res.end('index.html not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(INDEX_HTML).pipe(res);
    return;
  }

  if (req.method === 'GET' && urlPath.startsWith('/api/icon/')) {
    const projectId = decodeURIComponent(urlPath.slice('/api/icon/'.length));
    try {
      const project = getResolvedProjects().find((p) => p.id === projectId);
      if (!project || !project.hasIcon) {
        res.writeHead(404);
        res.end('Icon not found');
        return;
      }
      const ext = path.extname(project.iconPath).toLowerCase();
      const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'max-age=120' });
      fs.createReadStream(project.iconPath).pipe(res);
    } catch {
      res.writeHead(500);
      res.end('Failed to load icon');
    }
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/projects') {
    try {
      const projects = getResolvedProjects().map(toPublicProject);
      sendJson(res, 200, { projects });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && urlPath.startsWith('/api/artifacts/')) {
    const projectId = decodeURIComponent(urlPath.slice('/api/artifacts/'.length));
    try {
      const project = getResolvedProjects().find((p) => p.id === projectId);
      if (!project) {
        sendJson(res, 404, { error: 'Project not found' });
        return;
      }
      const artifacts = listProjectArtifacts(project.id, project.androidDir);
      sendJson(res, 200, {
        projectId: project.id,
        projectName: project.name,
        lastArtifact: artifacts.length > 0 ? artifacts[0] : null,
        artifacts,
      });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && urlPath.startsWith('/api/download/')) {
    const projectId = decodeURIComponent(urlPath.slice('/api/download/'.length));
    const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    const relFile = parsedUrl.searchParams.get('file') || '';

    try {
      const project = getResolvedProjects().find((p) => p.id === projectId);
      if (!project) {
        sendJson(res, 404, { error: 'Project not found' });
        return;
      }
      if (!relFile) {
        sendJson(res, 400, { error: 'Missing file parameter' });
        return;
      }

      const outputsDir = path.resolve(project.androidDir, 'app', 'build', 'outputs');
      const targetPath = path.resolve(outputsDir, relFile);
      const outputsPrefix = outputsDir.endsWith(path.sep) ? outputsDir : outputsDir + path.sep;
      const isInsideOutputs =
        process.platform === 'win32'
          ? targetPath.toLowerCase().startsWith(outputsPrefix.toLowerCase())
          : targetPath.startsWith(outputsPrefix);

      const lowerTarget = targetPath.toLowerCase();
      if (!isInsideOutputs || (!lowerTarget.endsWith('.apk') && !lowerTarget.endsWith('.aab'))) {
        sendJson(res, 403, { error: 'Invalid file path' });
        return;
      }

      if (!fs.existsSync(targetPath)) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }

      const stat = fs.statSync(targetPath);
      if (!stat.isFile()) {
        sendJson(res, 404, { error: 'File not found' });
        return;
      }

      const fileName = path.basename(targetPath);
      const safeFileName = fileName.replace(/["\r\n]/g, '');
      const contentType = lowerTarget.endsWith('.apk')
        ? 'application/vnd.android.package-archive'
        : 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${safeFileName}"`,
        'Content-Length': stat.size,
      });
      fs.createReadStream(targetPath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/status') {
    sendJson(res, 200, {
      ...getPublicStatus(),
      logs: state.logs,
    });
    return;
  }

  if (req.method === 'GET' && urlPath === '/api/logs/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: init\ndata: ${JSON.stringify({ ...getPublicStatus(), logs: state.logs })}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/logs/clear') {
    state.logs = [];
    broadcast('clear', {});
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/build/stop') {
    if (!state.running || !state.activeJob) {
      sendJson(res, 200, { ok: true, stopped: false });
      return;
    }
    const jobId = state.activeJob.id;
    const project = getResolvedProjects().find((p) => p.id === state.activeJob.projectId);
    state.stoppingJobId = jobId;
    state.lastEnvSignature = null;
    appendLog('meta', `Closing build #${jobId} (${state.activeJob.task}) and stopping daemon...`);
    if (activeProcess) {
      killProcessTree(activeProcess);
    }
    if (project) {
      stopGradleDaemon(project.androidDir);
    }
    sendJson(res, 200, { ok: true, stopped: true, jobId });
    return;
  }

  if (req.method === 'POST' && urlPath === '/api/build') {
    try {
      const body = await readJsonBody(req);
      const projectId = typeof body.projectId === 'string' ? body.projectId : '';
      const buildType = typeof body.buildType === 'string' ? body.buildType.toLowerCase() : '';
      const format = typeof body.format === 'string' ? body.format.toLowerCase() : '';

      const project = getResolvedProjects().find((p) => p.id === projectId);
      if (!project) {
        sendJson(res, 400, { error: 'Invalid projectId' });
        return;
      }
      if (!ALLOWED_BUILD_TYPES.has(buildType)) {
        sendJson(res, 400, { error: 'Invalid buildType' });
        return;
      }
      if (!ALLOWED_FORMATS.has(format)) {
        sendJson(res, 400, { error: 'Invalid format' });
        return;
      }

      const modeCfg = buildType === 'debug' ? project.debug : project.release;
      const task = format === 'aab' ? modeCfg.aabTask : modeCfg.apkTask;

      const job = {
        id: state.nextJobId++,
        projectId: project.id,
        projectName: project.name,
        packageName: modeCfg.packageName,
        versionCode: project.versionCode,
        buildType,
        format,
        task,
        apiUrl: modeCfg.env?.EXPO_PUBLIC_API_URL || '',
        status: 'queued',
        _internal: {
          androidDir: project.androidDir,
          architectures: project.architectures,
          env: modeCfg.env || {},
        },
      };

      const publicJob = { ...job };
      delete publicJob._internal;

      state.queue.push(job);
      emitStatus();
      sendJson(res, 202, { ok: true, job: publicJob });
      processQueue();
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Application Studio running at http://localhost:${PORT}`);
});

process.on('SIGINT', () => {
  if (activeProcess) killProcessTree(activeProcess);
  process.exit(0);
});

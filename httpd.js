const childProcess = require("child_process");
const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");

const DAEMON_NAME = "com.leo.localserver";
const WEB_ROOT = "/Users/Shared/https";
const RUNTIME_DIR = path.join(__dirname, "tmp");
const CONFIG_PATH = path.join(RUNTIME_DIR, "server-config.json");
const ROOT_CA_PATH = path.join(RUNTIME_DIR, "rootCA.pem");
const DAEMON_PLIST_LOCAL = path.join(RUNTIME_DIR, "daemon.plist");
const DAEMON_SERVICE_LOCAL = path.join(RUNTIME_DIR, "daemon.service");

function ensureRuntimeDir() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
}

function resolveMkcertPath() {
  const candidates = [
    process.env.MKCERT_PATH || "",
    "/opt/homebrew/bin/mkcert",
    "/usr/local/bin/mkcert",
    "/usr/bin/mkcert"
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p;
  }
  try {
    const p = childProcess.execSync("command -v mkcert", { encoding: "utf8" }).trim();
    if (p) return p;
  } catch (_) {
  }
  return "mkcert";
}

function sanitizeHostLabel(v) {
  let out = String(v || "app").toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  if (!out) out = "app";
  return out;
}

function discoverHostLabel() {
  if (os.platform() === "darwin") {
    try {
      const v = childProcess.execSync("scutil --get LocalHostName", { encoding: "utf8" }).trim();
      if (v) return sanitizeHostLabel(v);
    } catch (_) {
    }
  }
  return sanitizeHostLabel(String(os.hostname() || "").replace(/\.local$/i, ""));
}

function discoverIpAddress() {
  const net = os.networkInterfaces();
  for (const name of Object.keys(net)) {
    for (const addr of net[name] || []) {
      const fam = String(addr.family);
      if ((fam === "IPv4" || fam === "4") && addr.internal === false && !String(addr.address || "").startsWith("169.254.")) {
        return addr.address;
      }
    }
  }
  return "127.0.0.1";
}

function discoverConfig() {
  const hostName = `${discoverHostLabel()}.local`;
  const ipAddress = discoverIpAddress();
  return {
    hostName,
    ipAddress,
    certFilePath: path.join(RUNTIME_DIR, `${hostName}.pem`),
    keyFilePath: path.join(RUNTIME_DIR, `${hostName}-key.pem`),
    caFilePath: ROOT_CA_PATH
  };
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    if (raw && raw.hostName && raw.ipAddress) {
      return {
        hostName: raw.hostName,
        ipAddress: raw.ipAddress,
        certFilePath: raw.certFilePath || path.join(RUNTIME_DIR, raw.certFileName || `${raw.hostName}.pem`),
        keyFilePath: raw.keyFilePath || path.join(RUNTIME_DIR, raw.keyFileName || `${raw.hostName}-key.pem`),
        caFilePath: raw.caFilePath || ROOT_CA_PATH
      };
    }
  } catch (_) {
  }
  return null;
}

function writeConfig(cfg) {
  ensureRuntimeDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
}

function pemToDer(pem) {
  const text = Buffer.isBuffer(pem) ? pem.toString("utf8") : String(pem || "");
  const m = text.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/);
  if (!m) return null;
  const b64 = m[1].replace(/[\r\n\s]/g, "");
  if (!b64) return null;
  try {
    return Buffer.from(b64, "base64");
  } catch (_) {
    return null;
  }
}

function shellRun(cmd, opts = {}) {
  return childProcess.execSync(cmd, { stdio: "inherit", ...opts });
}

function syncRootCaFromMkcert(cfg, mkcertPath) {
  const caroot = childProcess.execFileSync(mkcertPath, ["-CAROOT"], { encoding: "utf8" }).trim();
  const caSrc = path.join(caroot, "rootCA.pem");
  if (fs.existsSync(caSrc)) fs.copyFileSync(caSrc, cfg.caFilePath);
}

function ensureCertificate(cfg, mkcertPath, forceRegenerate = false) {
  const hasCert = fs.existsSync(cfg.certFilePath) && fs.existsSync(cfg.keyFilePath);
  if (!hasCert || forceRegenerate) {
    console.log("Generating certificates...");
    childProcess.execFileSync(mkcertPath, [
      "-cert-file", cfg.certFilePath,
      "-key-file", cfg.keyFilePath,
      cfg.hostName,
      cfg.ipAddress
    ], { stdio: "inherit" });
  }
}

function installDaemon(cfg) {
  const isMac = os.platform() === "darwin";
  const scriptPath = __filename;
  const nodePath = process.execPath;
  const cwd = process.cwd();

  if (isMac) {
    const plistPath = `/Library/LaunchDaemons/${DAEMON_NAME}.plist`;
    const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key><string>${DAEMON_NAME}</string>\n  <key>ProgramArguments</key>\n  <array><string>${nodePath}</string><string>${scriptPath}</string></array>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key><true/>\n  <key>WorkingDirectory</key><string>${cwd}</string>\n</dict>\n</plist>\n`;
    fs.writeFileSync(DAEMON_PLIST_LOCAL, plist);
    shellRun(`sudo cp ${DAEMON_PLIST_LOCAL} ${plistPath}`);
    try { shellRun(`sudo launchctl unload ${plistPath}`); } catch (_) {}
    shellRun(`sudo launchctl load ${plistPath}`);
    console.log("macOS daemon installed and started.");
    return;
  }

  const servicePath = `/etc/systemd/system/${DAEMON_NAME}.service`;
  const service = `[Unit]\nDescription=Local HTTPS Node Server\nAfter=network.target\n\n[Service]\nExecStart=${nodePath} ${scriptPath}\nWorkingDirectory=${cwd}\nRestart=always\nUser=root\n\n[Install]\nWantedBy=multi-user.target\n`;
  fs.writeFileSync(DAEMON_SERVICE_LOCAL, service);
  shellRun(`sudo cp ${DAEMON_SERVICE_LOCAL} ${servicePath}`);
  shellRun("sudo systemctl daemon-reload");
  shellRun(`sudo systemctl enable ${DAEMON_NAME}`);
  shellRun(`sudo systemctl start ${DAEMON_NAME}`);
  console.log("Linux daemon installed and started.");
}

function uninstallService(cfg) {
  if (os.platform() === "darwin") {
    const plistPath = `/Library/LaunchDaemons/${DAEMON_NAME}.plist`;
    try { childProcess.execSync(`launchctl unload ${plistPath}`); } catch (_) {}
    try { fs.unlinkSync(plistPath); } catch (_) {}
  } else {
    const servicePath = `/etc/systemd/system/${DAEMON_NAME}.service`;
    try { childProcess.execSync(`systemctl stop ${DAEMON_NAME}`); } catch (_) {}
    try { childProcess.execSync(`systemctl disable ${DAEMON_NAME}`); } catch (_) {}
    try { fs.unlinkSync(servicePath); } catch (_) {}
    try { childProcess.execSync("systemctl daemon-reload"); } catch (_) {}
  }

  for (const p of [cfg.certFilePath, cfg.keyFilePath, cfg.caFilePath, CONFIG_PATH, DAEMON_PLIST_LOCAL, DAEMON_SERVICE_LOCAL]) {
    try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
  }
}

function contentTypeFor(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".html") return "text/html";
  if (ext === ".css") return "text/css";
  if (ext === ".js") return "application/javascript";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".png") return "image/png";
  if (ext === ".gif") return "image/gif";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".webp") return "image/webp";
  if (ext === ".ico") return "image/x-icon";
  return "application/octet-stream";
}

function createHelpHtml(cfg) {
  return `<!DOCTYPE html><html><head><title>httpd Help</title><style>body{font-family:sans-serif;max-width:900px;margin:30px auto;padding:0 20px;line-height:1.5}code{background:#f0f0f0;padding:2px 6px;border-radius:4px}li{margin-bottom:8px}</style></head><body><h1>Local httpd Help</h1><p>Detected host: <code>${cfg.hostName}</code></p><p>Detected IP: <code>${cfg.ipAddress}</code></p><h2>Endpoints</h2><ul><li><code>/</code> Dynamic index</li><li><code>/ca</code> Redirect to CA certificate download</li><li><code>/ca.cer</code> Root CA certificate (recommended for import)</li><li><code>/ca.pem</code> Root CA certificate in PEM text format</li><li><code>/help</code> This help page</li><li><code>/trust-check</code> Browser trust/connectivity diagnostics</li><li><code>/restart</code> Restart daemon process (launchd/systemd brings it back)</li><li><code>/uninstall</code> Stop and uninstall daemon/service, remove generated files</li></ul><h2>Trust Setup (Client Devices)</h2><ol><li>Open <code>http://${cfg.ipAddress}/help</code> on the device.</li><li>Download <code>http://${cfg.ipAddress}/ca.cer</code> and install it as a trusted root certificate on that device.</li><li>Then use <code>https://${cfg.hostName}/</code> or <code>https://${cfg.ipAddress}/</code>.</li></ol></body></html>`;
}

function createTrustCheckHtml(cfg) {
  return `<!DOCTYPE html><html><head><title>Trust Check</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:light dark;--bg:#f7f9fc;--fg:#0f172a;--muted:#475569;--ok:#065f46;--warn:#92400e;--err:#991b1b;--card:#ffffff;--line:#dbe1ea}@media (prefers-color-scheme: dark){:root{--bg:#0d1117;--fg:#e6edf3;--muted:#93a4b8;--ok:#34d399;--warn:#f59e0b;--err:#f87171;--card:#161b22;--line:#2b3440}}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif}main{max-width:900px;margin:24px auto;padding:0 14px}.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px;margin:12px 0}.muted{color:var(--muted)} .ok{color:var(--ok)} .warn{color:var(--warn)} .err{color:var(--err)} code{background:rgba(127,127,127,.18);padding:1px 5px;border-radius:4px}</style></head><body><main><h1>Trust Check</h1><p class="muted">This page checks whether your browser can reach and trust the HTTPS endpoint for this server.</p><div class="card"><p><strong>Targets</strong></p><p>Host: <code>${cfg.hostName}</code><br>IP: <code>${cfg.ipAddress}</code></p><p><a href="/ca.cer">Download CA certificate (.cer)</a></p></div><div class="card"><p id="result">Running checks...</p><ul id="details"></ul></div><script>const details=document.getElementById('details');const result=document.getElementById('result');const add=(m,c)=>{const li=document.createElement('li');li.textContent=m;if(c)li.className=c;details.appendChild(li)};async function probe(u,l){try{await fetch(u,{mode:'no-cors',cache:'no-store'});add(l+': reachable','ok');return true}catch(e){add(l+': blocked or untrusted ('+e.name+')','err');return false}};(async()=>{const p1=await probe('https://${cfg.ipAddress}/help?ts='+Date.now(),'HTTPS via IP');const p2=await probe('https://${cfg.hostName}/help?ts='+Date.now(),'HTTPS via hostname');add('Current page protocol: '+location.protocol,'muted');if(location.protocol==='https:')add('You are already on HTTPS for this diagnostic page.','ok');if(p1&&p2){result.textContent='HTTPS connectivity and trust look good for hostname and IP.';result.className='ok'}else if(p1||p2){result.textContent='Partial trust detected: one HTTPS target works but the other fails. Import /ca.cer into System keychain (Always Trust), then restart Chrome.';result.className='warn'}else{result.textContent='Browser could not complete HTTPS probes. Install /ca.cer into System keychain, set Always Trust, then restart browser.';result.className='err'}})();</script></main></body></html>`;
}

async function createIndexHtml(cfg) {
  const title = `${cfg.hostName} 🏠`;
  const css = `:root{color-scheme:light dark;--bg:#f0f0f0;--fg:#111;--card-bg:#fff;--card-border:#eee;--card-shadow:0 4px 10px rgba(0,0,0,.12);--thumb-inset:inset 0 -10px 18px rgba(0,0,0,.12);--thumb-shadow:0 10px 24px rgba(0,0,0,.20);--card-min:170px;--card-max:260px}@media (prefers-color-scheme: dark){:root{--bg:#111315;--fg:#e8eaed;--card-bg:#1b1e21;--card-border:#2a2f35;--card-shadow:0 8px 24px rgba(0,0,0,.45);--thumb-inset:inset 0 -12px 20px rgba(0,0,0,.35);--thumb-shadow:0 14px 28px rgba(0,0,0,.45)}}body{font-family:sans-serif;background:var(--bg);color:var(--fg);padding:14px;margin:0}.grid{display:flex;flex-wrap:wrap;gap:12px;align-items:flex-start}.card{background:var(--card-bg);border-radius:10px;overflow:hidden;width:clamp(var(--card-min),12.5vw,var(--card-max));min-width:var(--card-min);text-decoration:none;color:var(--fg);box-shadow:var(--card-shadow);display:block;transition:transform .2s;border:1px solid var(--card-border)}.card:hover{transform:scale(1.02)}.thumbnail-container{width:100%;aspect-ratio:3/2;overflow:hidden;position:relative;background:var(--card-bg);border-bottom:1px solid var(--card-border);box-shadow:var(--thumb-inset)}.thumbnail{width:800%;height:800%;transform:scale(.125);transform-origin:top left;border:none;pointer-events:none;box-shadow:var(--thumb-shadow)}.title{padding:10px 9px;font-size:13px;font-weight:bold;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`;

  let cards = "";
  if (fs.existsSync(WEB_ROOT)) {
    const files = (await fs.promises.readdir(WEB_ROOT))
      .filter((f) => f.endsWith(".html") && f !== "index.html")
      .map((f) => ({ name: f, full: path.join(WEB_ROOT, f), mtimeMs: fs.statSync(path.join(WEB_ROOT, f)).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const file of files) {
      let pageTitle = file.name;
      try {
        const html = fs.readFileSync(file.full, "utf8");
        const m = html.match(/<title>(.*?)<\/title>/i);
        if (m) pageTitle = m[1];
      } catch (_) {
      }
      cards += `<a href="/${file.name}" class="card"><div class="thumbnail-container"><iframe src="/${file.name}" class="thumbnail" scrolling="no" tabindex="-1"></iframe></div><div class="title">${pageTitle}</div></a>`;
    }
  } else {
    cards = `<p>Web root directory not found. Please create ${WEB_ROOT}</p>`;
  }

  return `<!DOCTYPE html><html><head><title>${title}</title><style>${css}</style></head><body><div class="grid">${cards}</div></body></html>`;
}

async function handleRequest(req, res, ctx) {
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;

  if (p === "/ca") {
    res.writeHead(302, { "Location": "/ca.cer", "Content-Type": "text/plain", "Cache-Control": "no-store" });
    res.end("Redirecting to /ca.cer\n");
    return;
  }

  if (p === "/ca.cer") {
    const der = pemToDer(ctx.rootCaContent);
    if (!der) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("Root CA certificate is not available.\n");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/pkix-cert",
      "Content-Disposition": "attachment; filename=\"rootCA.cer\"",
      "Cache-Control": "no-store"
    });
    res.end(der);
    return;
  }

  if (p === "/ca.pem") {
    if (!ctx.rootCaContent || ctx.rootCaContent.length === 0) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("Root CA certificate is not available.\n");
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/x-pem-file",
      "Content-Disposition": "attachment; filename=\"rootCA.pem\"",
      "Cache-Control": "no-store"
    });
    res.end(ctx.rootCaContent);
    return;
  }

  if (p === "/help") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(createHelpHtml(ctx.config));
    return;
  }

  if (p === "/trust-check") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(createTrustCheckHtml(ctx.config));
    return;
  }

  if (p === "/restart") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("Restarting daemon process. Launch service should bring it back in a moment.\n");
    setTimeout(() => ctx.shutdown(), 250);
    return;
  }

  if (p === "/uninstall") {
    try {
      uninstallService(ctx.config);
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("Uninstalled daemon and removed generated files. Server is shutting down.\n");
      setTimeout(() => ctx.shutdown(), 250);
    } catch (e) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`Uninstall failed: ${e.message}\n`);
    }
    return;
  }

  if (p === "/" || p === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(await createIndexHtml(ctx.config));
    return;
  }

  const rel = path.normalize(p).replace(/^([/\\])+/, "");
  const full = path.resolve(path.join(WEB_ROOT, rel));
  const root = path.resolve(WEB_ROOT);
  if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }

  const stat = fs.statSync(full);
  if (!stat.isFile()) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    res.end("Forbidden\n");
    return;
  }

  res.writeHead(200, { "Content-Type": contentTypeFor(full) });
  res.end(fs.readFileSync(full));
}

function installMode() {
  ensureRuntimeDir();
  const cfg = discoverConfig();
  const mkcert = resolveMkcertPath();

  writeConfig(cfg);
  console.log(`Discovered hostName: ${cfg.hostName}`);
  console.log(`Discovered ipAddress: ${cfg.ipAddress}`);
  console.log("Running as standard user. Checking dependencies...");

  try {
    childProcess.execFileSync(mkcert, ["-help"], { stdio: "ignore" });
  } catch (_) {
    console.log("mkcert is missing. Attempting installation...");
    if (os.platform() === "darwin") shellRun("brew install mkcert");
    else shellRun("sudo apt-get update && sudo apt-get install -y libnss3-tools mkcert");
    childProcess.execFileSync(resolveMkcertPath(), ["-install"], { stdio: "inherit" });
  }

  syncRootCaFromMkcert(cfg, resolveMkcertPath());
  ensureCertificate(cfg, resolveMkcertPath(), false);

  console.log("Requesting sudo password to install daemon...");
  installDaemon(cfg);
}

function daemonMode() {
  const savedCfg = readConfig();
  const currentCfg = discoverConfig();
  const configChanged = (
    !savedCfg ||
    savedCfg.hostName !== currentCfg.hostName ||
    savedCfg.ipAddress !== currentCfg.ipAddress
  );
  let cfg = configChanged ? currentCfg : savedCfg;

  if (configChanged) {
    console.log(`Detected network identity change. host=${cfg.hostName} ip=${cfg.ipAddress}`);
  }

  writeConfig(cfg);
  const mkcertPath = resolveMkcertPath();
  syncRootCaFromMkcert(cfg, mkcertPath);
  ensureCertificate(cfg, mkcertPath, configChanged);

  let rootCaContent = "";
  if (fs.existsSync(cfg.caFilePath)) {
    rootCaContent = fs.readFileSync(cfg.caFilePath);
  }

  const tls = {
    key: fs.readFileSync(cfg.keyFilePath),
    cert: fs.readFileSync(cfg.certFilePath)
  };

  let httpServer;
  let httpsServer;
  const ctx = {
    config: cfg,
    rootCaContent,
    shutdown: () => {
      httpServer.close(() => {});
      httpsServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000);
    }
  };

  const wrap = (req, res) => handleRequest(req, res, ctx).catch((e) => {
    console.log(`Request failed for ${req.url}: ${e.message}`);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal Server Error\n");
  });

  httpServer = http.createServer(wrap);
  httpsServer = https.createServer(tls, wrap);

  httpServer.listen(80, "0.0.0.0", () => {
    console.log("HTTP onboarding server listening on port 80");
    console.log(`Help endpoint: http://${cfg.ipAddress}/help`);
  });

  httpsServer.listen(443, "0.0.0.0", () => {
    console.log("HTTPS secure server listening on port 443");
    console.log(`Help endpoint: https://${cfg.hostName}/help`);
  });
}

function main() {
  if (process.getuid && process.getuid() === 0) daemonMode();
  else installMode();
}

main();

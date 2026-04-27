#!/usr/bin/env node
/**
 * openclaw-watchdog
 *
 * Monitors OpenClaw's gateway process and heals it when it goes down.
 * Cross-platform (Windows, macOS, Linux). Self-improving via incident tracking.
 *
 * Author: Simon Paige <simonlpaige@gmail.com>
 * License: MIT
 */

'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync, execFileSync } = require('child_process');

// ===== DEFAULTS =====

const DEFAULTS = {
  gatewayPort: 18789,
  gatewayHost: '127.0.0.1',
  healthPath: '/health',
  checkTimeoutMs: 5000,
  restartCooldownMs: 30000,
  circuitBreakerMaxRestarts: 3,
  circuitBreakerWindowMs: 15 * 60 * 1000,    // 15 minutes
  watchIntervalMs: 5 * 60 * 1000,            // 5 minutes
  memoryAlertThresholdMb: 500,               // alert if free RAM drops below this
  diskAlertThresholdGb: 5,                   // alert if free disk drops below this
  learningWindowSamples: 50,                 // samples before threshold auto-tune
  falsePositiveToleranceRate: 0.8,           // if 80%+ of alerts were false positives, lower threshold
  thresholdAdjustStep: 0.1,                  // adjust by 10% per learning cycle
  incidentLogMaxLines: 5000,
  patternSummaryEvery: 100,
};

// ===== CONFIG =====

const CONFIG_DIR = path.join(os.homedir(), '.openclaw-watchdog');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const LEARNED_FILE = path.join(CONFIG_DIR, 'learned.json');
const STATE_FILE = path.join(CONFIG_DIR, 'state.json');
const INCIDENTS_FILE = path.join(CONFIG_DIR, 'incidents.jsonl');
const PATTERNS_FILE = path.join(CONFIG_DIR, 'PATTERNS.md');

function ensureConfigDir() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

function loadConfig() {
  ensureConfigDir();
  let userConfig = {};
  try {
    userConfig = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
  } catch (_) { /* no config file, that's fine */ }
  return Object.assign({}, DEFAULTS, userConfig);
}

// ===== LEARNED THRESHOLDS =====

function loadLearned() {
  try {
    return JSON.parse(fs.readFileSync(LEARNED_FILE, 'utf-8'));
  } catch (_) {
    return {
      memoryAlertThresholdMb: null,
      diskAlertThresholdGb: null,
      samples: {
        memory: [],    // { ts, freeRam, gatewayWentDown }
        disk: [],
      },
    };
  }
}

function saveLearned(learned) {
  ensureConfigDir();
  fs.writeFileSync(LEARNED_FILE, JSON.stringify(learned, null, 2));
}

/**
 * After enough samples, check whether a threshold is generating mostly
 * false positives. If it is, nudge the threshold down so it fires less often.
 * "False positive" here means: alert fired but the gateway stayed healthy.
 */
function maybeTuneThreshold(cfg, learned, alertType) {
  const samples = learned.samples[alertType];
  if (!samples || samples.length < cfg.learningWindowSamples) return cfg;

  const recentWindow = samples.slice(-cfg.learningWindowSamples);
  const falsePositives = recentWindow.filter(s => !s.gatewayWentDown).length;
  const fpRate = falsePositives / recentWindow.length;

  const thresholdKey = alertType === 'memory' ? 'memoryAlertThresholdMb' : 'diskAlertThresholdGb';
  const currentThreshold = learned[thresholdKey] !== null
    ? learned[thresholdKey]
    : cfg[thresholdKey];

  if (fpRate >= cfg.falsePositiveToleranceRate) {
    // Threshold is too sensitive - lower it so it fires less
    const newThreshold = parseFloat((currentThreshold * (1 - cfg.thresholdAdjustStep)).toFixed(1));
    learned[thresholdKey] = newThreshold;
    learned.samples[alertType] = [];  // reset window after tuning
    saveLearned(learned);
    return Object.assign({}, cfg, { [thresholdKey]: newThreshold });
  }

  return cfg;
}

// ===== STATE =====

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf-8'));
  } catch (_) {
    return {
      circuitBreaker: {
        tripped: false,
        restartTimestamps: [],
        trippedAt: null,
      },
      consecutiveHealthy: 0,
      lastCheck: null,
      lastIncidentTs: null,
      totalIncidents: 0,
      totalFixes: 0,
      mttrSamples: [],       // milliseconds from incident to fix
    };
  }
}

function saveState(state) {
  ensureConfigDir();
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ===== CIRCUIT BREAKER =====

function checkCircuitBreaker(state, cfg) {
  const cb = state.circuitBreaker;
  if (cb.tripped) return { tripped: true, reason: 'Circuit breaker tripped - manual reset required' };

  const windowStart = Date.now() - cfg.circuitBreakerWindowMs;
  cb.restartTimestamps = cb.restartTimestamps.filter(ts => ts > windowStart);

  if (cb.restartTimestamps.length >= cfg.circuitBreakerMaxRestarts) {
    cb.tripped = true;
    cb.trippedAt = new Date().toISOString();
    return { tripped: true, reason: `${cfg.circuitBreakerMaxRestarts} restarts in 15 minutes - backing off` };
  }

  return { tripped: false };
}

function recordRestart(state) {
  state.circuitBreaker.restartTimestamps.push(Date.now());
}

function resetCircuitBreaker(state) {
  state.circuitBreaker.tripped = false;
  state.circuitBreaker.trippedAt = null;
  state.circuitBreaker.restartTimestamps = [];
}

// ===== INCIDENT LOG =====

function appendIncident(incident) {
  ensureConfigDir();
  try {
    fs.appendFileSync(INCIDENTS_FILE, JSON.stringify(incident) + '\n');
  } catch (_) { /* ignore */ }
}

function countIncidents() {
  try {
    const content = fs.readFileSync(INCIDENTS_FILE, 'utf-8');
    return content.trim().split('\n').filter(Boolean).length;
  } catch (_) { return 0; }
}

function loadAllIncidents() {
  try {
    return fs.readFileSync(INCIDENTS_FILE, 'utf-8')
      .trim().split('\n').filter(Boolean)
      .map(line => { try { return JSON.parse(line); } catch (_) { return null; } })
      .filter(Boolean);
  } catch (_) { return []; }
}

// ===== PATTERN ANALYSIS =====

function analyzePatterns() {
  const incidents = loadAllIncidents();
  if (incidents.length === 0) return { total: 0, top: [] };

  const counts = {};
  for (const inc of incidents) {
    const key = inc.type || 'unknown';
    counts[key] = (counts[key] || 0) + 1;
  }

  const sorted = Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  return {
    total: incidents.length,
    top: sorted.map(([type, count]) => ({
      type,
      count,
      pct: Math.round((count / incidents.length) * 100),
    })),
    firstSeen: incidents[0]?.ts,
    lastSeen: incidents[incidents.length - 1]?.ts,
  };
}

function maybeWritePatternSummary(cfg) {
  const total = countIncidents();
  if (total > 0 && total % cfg.patternSummaryEvery === 0) {
    writePatternsFile();
  }
}

function writePatternsFile() {
  const p = analyzePatterns();
  if (p.total === 0) return;

  const lines = [
    `# OpenClaw Watchdog - Incident Patterns`,
    ``,
    `Generated ${new Date().toISOString()}. Based on ${p.total} incidents.`,
    ``,
    `## Top recurring incident types`,
    ``,
  ];

  for (const entry of p.top) {
    lines.push(`### ${entry.type} (${entry.count} times, ${entry.pct}% of total)`);
    lines.push(`Count: ${entry.count}  `);
    lines.push(`Share: ${entry.pct}%`);
    lines.push('');
  }

  lines.push(`## What this means`);
  lines.push('');
  lines.push('This file just counts. It does not diagnose. Use it to spot what fails most often, then go read those incidents in incidents.jsonl to figure out why.');
  lines.push('');

  ensureConfigDir();
  fs.writeFileSync(PATTERNS_FILE, lines.join('\n'));
}

// ===== HEALTH CHECKS =====

function checkGatewayAPI(cfg) {
  return new Promise((resolve) => {
    const req = http.get(
      {
        host: cfg.gatewayHost,
        port: cfg.gatewayPort,
        path: cfg.healthPath,
        timeout: cfg.checkTimeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve({
          ok: res.statusCode === 200,
          status: res.statusCode,
          body: data.substring(0, 300),
        }));
      }
    );
    req.on('error', err => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

function checkGatewayStatus() {
  try {
    const result = spawnSync('openclaw', ['gateway', 'status'], {
      encoding: 'utf-8',
      timeout: 15000,
      windowsHide: true,
    });
    const out = (result.stdout || '') + (result.stderr || '');
    const isRunning = /running|pid\s*[:=]\s*\d+/i.test(out);
    return { ok: isRunning, output: out.trim().substring(0, 500) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function checkMemory(cfg, learned) {
  const freeMb = Math.round(os.freemem() / 1024 / 1024);
  const totalMb = Math.round(os.totalmem() / 1024 / 1024);
  const threshold = learned.memoryAlertThresholdMb !== null
    ? learned.memoryAlertThresholdMb
    : cfg.memoryAlertThresholdMb;

  return {
    ok: freeMb >= threshold,
    freeMb,
    totalMb,
    threshold,
    freePercent: Math.round((freeMb / totalMb) * 100),
  };
}

async function checkDisk(cfg, learned) {
  const threshold = learned.diskAlertThresholdGb !== null
    ? learned.diskAlertThresholdGb
    : cfg.diskAlertThresholdGb;

  // Node 18+ has fs.statfs. Fall back gracefully on older nodes.
  if (fs.statfs) {
    return new Promise((resolve) => {
      const checkPath = process.platform === 'win32'
        ? (os.homedir().split(':')[0] + ':\\')
        : '/';
      fs.statfs(checkPath, (err, stats) => {
        if (err) {
          resolve({ ok: true, error: `statfs failed: ${err.message}`, threshold });
          return;
        }
        const freeGb = parseFloat(((stats.bfree * stats.bsize) / 1024 / 1024 / 1024).toFixed(1));
        const totalGb = parseFloat(((stats.blocks * stats.bsize) / 1024 / 1024 / 1024).toFixed(1));
        resolve({ ok: freeGb >= threshold, freeGb, totalGb, threshold });
      });
    });
  }

  // Fallback: skip disk check rather than crash
  return { ok: true, skipped: true, reason: 'Node <18, fs.statfs unavailable' };
}

function checkOcLogs() {
  const logCandidates = [
    path.join(os.homedir(), '.openclaw', 'logs'),
    path.join(os.homedir(), 'AppData', 'Roaming', 'openclaw', 'logs'),
    '/var/log/openclaw',
  ];

  for (const dir of logCandidates) {
    if (!fs.existsSync(dir)) continue;
    try {
      const files = fs.readdirSync(dir)
        .filter(f => f.endsWith('.log'))
        .sort().reverse().slice(0, 3);

      const issues = [];
      for (const f of files) {
        const content = fs.readFileSync(path.join(dir, f), 'utf-8');
        const lines = content.split('\n').slice(-80);
        const bad = lines.filter(l =>
          /FATAL|uncaughtException|unhandledRejection|heap out of memory|SIGKILL/i.test(l)
        );
        if (bad.length) {
          issues.push({ file: f, count: bad.length, sample: bad[bad.length - 1].substring(0, 200) });
        }
      }
      return { ok: issues.length === 0, issues };
    } catch (_) { /* readable log dir, but unreadable files - skip */ }
  }

  return { ok: true, skipped: true, reason: 'No OpenClaw log directory found' };
}

// ===== FIX LADDER =====

async function fixL1SoftCheck(cfg) {
  // L1: Wait 30s and recheck - maybe a transient blip
  await sleep(30000);
  const recheck = await checkGatewayAPI(cfg);
  return { level: 'L1', success: recheck.ok, detail: 'Waited 30s, rechecked API' };
}

async function fixL2Restart() {
  const result = spawnSync('openclaw', ['gateway', 'restart'], {
    encoding: 'utf-8', timeout: 30000, windowsHide: true,
  });
  const ok = result.status === 0;
  return {
    level: 'L2',
    attempted: true,
    success: ok,
    output: (result.stdout || '').trim().substring(0, 300),
  };
}

async function fixL3KillAndStart(cfg) {
  // Try to find and kill any node process on the gateway port, then start fresh
  let killed = false;
  if (process.platform === 'win32') {
    // Find PID on port
    try {
      const netstat = spawnSync('netstat', ['-ano'], { encoding: 'utf-8', timeout: 5000 });
      const lines = (netstat.stdout || '').split('\n');
      const line = lines.find(l => l.includes(`:${cfg.gatewayPort}`) && l.includes('LISTENING'));
      if (line) {
        const pid = line.trim().split(/\s+/).pop();
        if (pid && /^\d+$/.test(pid)) {
          spawnSync('taskkill', ['/F', '/PID', pid], { encoding: 'utf-8', timeout: 5000 });
          killed = true;
        }
      }
    } catch (_) { /* ignore */ }
  } else {
    // macOS / Linux: lsof or fuser
    try {
      const lsof = spawnSync('lsof', ['-ti', `tcp:${cfg.gatewayPort}`], {
        encoding: 'utf-8', timeout: 5000,
      });
      const pids = (lsof.stdout || '').trim().split('\n').filter(Boolean);
      for (const pid of pids) {
        spawnSync('kill', ['-9', pid], { encoding: 'utf-8', timeout: 3000 });
      }
      if (pids.length) killed = true;
    } catch (_) { /* ignore */ }
  }

  await sleep(3000);

  const start = spawnSync('openclaw', ['gateway', 'start'], {
    encoding: 'utf-8', timeout: 20000, windowsHide: true,
  });

  return {
    level: 'L3',
    killed,
    startStatus: start.status,
    output: (start.stdout || '').trim().substring(0, 300),
  };
}

async function runFixLadder(cfg, state) {
  const incidentStart = Date.now();
  const fixLog = [];

  // L1: soft wait + recheck
  const l1 = await fixL1SoftCheck(cfg);
  fixLog.push(l1);
  if (l1.success) return { success: true, fixLog, level: 'L1', mttrMs: Date.now() - incidentStart };

  // Check circuit breaker before doing anything more disruptive
  const cb = checkCircuitBreaker(state, cfg);
  if (cb.tripped) {
    return { success: false, fixLog, circuitBreakerTripped: true, reason: cb.reason };
  }

  // L2: restart command
  const l2 = await fixL2Restart();
  fixLog.push(l2);
  await sleep(10000);
  const apiAfterL2 = await checkGatewayAPI(cfg);
  if (apiAfterL2.ok) {
    recordRestart(state);
    state.totalFixes++;
    return { success: true, fixLog, level: 'L2', mttrMs: Date.now() - incidentStart };
  }

  // L3: kill + start
  const l3 = await fixL3KillAndStart(cfg);
  fixLog.push(l3);
  await sleep(12000);
  const apiAfterL3 = await checkGatewayAPI(cfg);
  if (apiAfterL3.ok) {
    recordRestart(state);
    state.totalFixes++;
    return { success: true, fixLog, level: 'L3', mttrMs: Date.now() - incidentStart };
  }

  // L4: alert + bail
  return {
    success: false,
    fixLog,
    level: 'L4',
    reason: 'L1-L3 exhausted, manual intervention needed',
    mttrMs: Date.now() - incidentStart,
  };
}

// ===== NOTIFICATIONS =====

async function notify(cfg, message, metadata) {
  const notifyCfg = cfg.notifications || {};
  const promises = [];

  if (notifyCfg.telegram) {
    const token = notifyCfg.telegram.botToken || process.env.OW_TELEGRAM_BOT_TOKEN;
    const chatId = notifyCfg.telegram.chatId || process.env.OW_TELEGRAM_CHAT_ID;
    if (token && chatId) {
      promises.push(postJson(
        `https://api.telegram.org/bot${token}/sendMessage`,
        { chat_id: chatId, text: `[openclaw-watchdog] ${message}`, parse_mode: 'HTML' }
      ).catch(e => ({ error: e.message })));
    }
  }

  if (notifyCfg.discordWebhook) {
    const url = notifyCfg.discordWebhook || process.env.OW_DISCORD_WEBHOOK;
    if (url) {
      promises.push(postJson(url, { content: `[openclaw-watchdog] ${message}` })
        .catch(e => ({ error: e.message })));
    }
  }

  if (notifyCfg.slackWebhook) {
    const url = notifyCfg.slackWebhook || process.env.OW_SLACK_WEBHOOK;
    if (url) {
      promises.push(postJson(url, { text: `[openclaw-watchdog] ${message}` })
        .catch(e => ({ error: e.message })));
    }
  }

  if (notifyCfg.genericWebhook) {
    const url = notifyCfg.genericWebhook || process.env.OW_GENERIC_WEBHOOK;
    if (url) {
      promises.push(postJson(url, { message, metadata, source: 'openclaw-watchdog' })
        .catch(e => ({ error: e.message })));
    }
  }

  return Promise.all(promises);
}

function postJson(url, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const parsed = new URL(url);
    const lib = parsed.protocol === 'https:' ? https : http;

    const req = lib.request(
      {
        host: parsed.host,
        path: parsed.pathname + parsed.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: 10000,
      },
      (res) => {
        res.resume();
        resolve({ status: res.statusCode });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Notification POST timed out')); });
    req.write(payload);
    req.end();
  });
}

// ===== MAIN RUN =====

async function runCheck(opts = {}) {
  const cfg = loadConfig();
  const learned = loadLearned();
  const state = loadState();
  const fixMode = opts.fix || false;
  const now = new Date().toISOString();

  state.lastCheck = now;

  const results = {
    ts: now,
    healthy: true,
    checks: {},
    actions: [],
    circuitBreaker: state.circuitBreaker,
  };

  // --- Run checks ---
  results.checks.gatewayApi = await checkGatewayAPI(cfg);
  results.checks.gatewayStatus = checkGatewayStatus();
  results.checks.memory = checkMemory(cfg, learned);
  results.checks.disk = await checkDisk(cfg, learned);
  results.checks.ocLogs = checkOcLogs();

  const gatewayDown = !results.checks.gatewayApi.ok;

  // Record threshold learning samples
  learned.samples.memory = learned.samples.memory || [];
  learned.samples.memory.push({
    ts: now,
    freeMb: results.checks.memory.freeMb,
    gatewayWentDown: gatewayDown,
  });
  if (learned.samples.memory.length > cfg.learningWindowSamples * 3) {
    learned.samples.memory = learned.samples.memory.slice(-cfg.learningWindowSamples * 2);
  }

  // Potentially tune thresholds
  maybeTuneThreshold(cfg, learned, 'memory');
  maybeTuneThreshold(cfg, learned, 'disk');
  saveLearned(learned);

  // --- Assess health ---
  if (gatewayDown) {
    results.healthy = false;
    state.totalIncidents++;
    state.consecutiveHealthy = 0;
    state.lastIncidentTs = now;

    const incident = {
      ts: now,
      type: 'gateway_down',
      details: results.checks.gatewayApi.error || `HTTP ${results.checks.gatewayApi.status}`,
    };
    appendIncident(incident);
    maybeWritePatternSummary(cfg);

    if (fixMode) {
      const fix = await runFixLadder(cfg, state);
      results.actions.push({ type: 'fix_ladder', ...fix });

      if (fix.success) {
        if (fix.mttrMs) {
          state.mttrSamples.push(fix.mttrMs);
          if (state.mttrSamples.length > 100) state.mttrSamples = state.mttrSamples.slice(-100);
        }
        incident.fixedBy = fix.level;
        incident.mttrMs = fix.mttrMs;
      } else {
        incident.fixFailed = true;
        incident.failReason = fix.reason;
        await notify(cfg,
          `Gateway down and could not be fixed. Reason: ${fix.reason || 'L1-L3 exhausted'}. Manual restart needed.`,
          results
        );
      }
    }
  } else {
    state.consecutiveHealthy++;
  }

  if (!results.checks.memory.ok && results.checks.memory.freeMb !== undefined) {
    const incident = {
      ts: now,
      type: 'low_memory',
      details: `${results.checks.memory.freeMb}MB free (threshold ${results.checks.memory.threshold}MB)`,
    };
    appendIncident(incident);
  }

  if (!results.checks.disk.ok && !results.checks.disk.skipped) {
    const incident = {
      ts: now,
      type: 'low_disk',
      details: `${results.checks.disk.freeGb}GB free (threshold ${results.checks.disk.threshold}GB)`,
    };
    appendIncident(incident);
  }

  if (!results.checks.ocLogs.ok && !results.checks.ocLogs.skipped) {
    const incident = {
      ts: now,
      type: 'crash_patterns_in_logs',
      details: results.checks.ocLogs.issues.map(i => `${i.file}:${i.count}`).join(', '),
    };
    appendIncident(incident);
  }

  saveState(state);

  return results;
}

async function watchDaemon(cfg) {
  const intervalMs = cfg.watchIntervalMs || DEFAULTS.watchIntervalMs;
  console.log(`Watching every ${Math.round(intervalMs / 1000)}s. Ctrl+C to stop.`);
  while (true) {
    const result = await runCheck({ fix: true });
    const ts = new Date().toISOString();
    if (result.healthy) {
      console.log(`[${ts}] OK`);
    } else {
      const fixed = result.actions.find(a => a.success);
      console.log(`[${ts}] UNHEALTHY - ${fixed ? `fixed (${fixed.level})` : 'fix failed'}`);
    }
    await sleep(intervalMs);
  }
}

function getStatus() {
  const state = loadState();
  const learned = loadLearned();
  const cfg = loadConfig();
  const total = countIncidents();
  const patterns = analyzePatterns();
  const avgMttr = state.mttrSamples.length
    ? Math.round(state.mttrSamples.reduce((a, b) => a + b, 0) / state.mttrSamples.length / 1000)
    : null;

  return {
    state,
    learned: {
      memoryThresholdMb: learned.memoryAlertThresholdMb ?? cfg.memoryAlertThresholdMb,
      diskThresholdGb: learned.diskAlertThresholdGb ?? cfg.diskAlertThresholdGb,
      memorySamples: (learned.samples.memory || []).length,
    },
    incidents: {
      total,
      topPatterns: patterns.top,
    },
    avgMttrSec: avgMttr,
    circuitBreaker: state.circuitBreaker,
  };
}

// ===== UTILITIES =====

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ===== EXPORTS =====

module.exports = {
  runCheck,
  watchDaemon,
  getStatus,
  analyzePatterns,
  writePatternsFile,
  resetCircuitBreaker,
  loadState,
  saveState,
  loadConfig,
  DEFAULTS,
  CONFIG_DIR,
};

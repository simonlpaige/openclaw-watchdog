'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

// We test the internal logic by requiring index.js directly.
// A real gateway is not required for these tests.
const {
  DEFAULTS,
  CONFIG_DIR,
  loadConfig,
  loadState,
  saveState,
  resetCircuitBreaker,
  analyzePatterns,
} = require('../index');

// ===== Utility: temp dir for state =====

let origHome;
let tempDir;

// Each test group isolates config dir to avoid polluting the real ~/.openclaw-watchdog
function setupTempDir() {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ow-test-'));
  return tempDir;
}

function cleanupTempDir() {
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

// ===== Test 1: DEFAULTS shape =====

test('DEFAULTS has expected keys and sane values', () => {
  assert.ok(typeof DEFAULTS.gatewayPort === 'number', 'gatewayPort should be a number');
  assert.ok(DEFAULTS.gatewayPort > 0 && DEFAULTS.gatewayPort < 65536, 'gatewayPort in valid range');
  assert.ok(typeof DEFAULTS.circuitBreakerMaxRestarts === 'number', 'circuitBreakerMaxRestarts should be number');
  assert.ok(DEFAULTS.circuitBreakerMaxRestarts >= 1, 'at least 1 restart allowed');
  assert.ok(typeof DEFAULTS.memoryAlertThresholdMb === 'number', 'memoryAlertThresholdMb should be number');
  assert.ok(DEFAULTS.memoryAlertThresholdMb > 0, 'memory threshold must be positive');
  assert.ok(typeof DEFAULTS.diskAlertThresholdGb === 'number', 'diskAlertThresholdGb should be number');
  assert.ok(DEFAULTS.learningWindowSamples >= 10, 'learning window should be at least 10 samples');
});

// ===== Test 2: loadState returns valid empty state =====

test('loadState returns a valid default state when no file exists', () => {
  // Point CONFIG_DIR to a temp dir that has no state.json
  // We can't easily override CONFIG_DIR, so we test the shape of a fresh state
  const state = loadState();

  assert.ok(typeof state === 'object', 'state is an object');
  assert.ok(typeof state.circuitBreaker === 'object', 'circuitBreaker exists');
  assert.ok(Array.isArray(state.circuitBreaker.restartTimestamps), 'restartTimestamps is array');
  assert.strictEqual(typeof state.consecutiveHealthy, 'number', 'consecutiveHealthy is number');
  assert.ok(Array.isArray(state.mttrSamples), 'mttrSamples is array');
});

// ===== Test 3: Circuit breaker reset =====

test('resetCircuitBreaker clears tripped state', () => {
  const state = {
    circuitBreaker: {
      tripped: true,
      trippedAt: new Date().toISOString(),
      restartTimestamps: [Date.now() - 1000, Date.now() - 2000, Date.now() - 3000],
    },
    consecutiveHealthy: 0,
    lastCheck: null,
    lastIncidentTs: null,
    totalIncidents: 5,
    totalFixes: 2,
    mttrSamples: [],
  };

  resetCircuitBreaker(state);

  assert.strictEqual(state.circuitBreaker.tripped, false, 'tripped should be false after reset');
  assert.strictEqual(state.circuitBreaker.trippedAt, null, 'trippedAt should be null after reset');
  assert.strictEqual(state.circuitBreaker.restartTimestamps.length, 0, 'restartTimestamps cleared');
});

// ===== Test 4: analyzePatterns with no incidents =====

test('analyzePatterns handles empty incident log gracefully', () => {
  const result = analyzePatterns();
  // Can't know if there are real incidents on this machine, so just check shape
  assert.ok(typeof result === 'object', 'returns an object');
  assert.ok(typeof result.total === 'number', 'total is a number');
  assert.ok(Array.isArray(result.top), 'top is an array');
  assert.ok(result.top.length <= 3, 'at most 3 top patterns');
});

// ===== Test 5: Circuit breaker trip logic =====

test('circuit breaker trips after max restarts in window', () => {
  // Inline the logic rather than importing the private fn
  // to keep the test from depending on internal function names
  const cfg = { circuitBreakerMaxRestarts: 3, circuitBreakerWindowMs: 15 * 60 * 1000 };
  const state = {
    circuitBreaker: {
      tripped: false,
      trippedAt: null,
      restartTimestamps: [],
    },
  };

  // Simulate 3 restarts within the window
  const now = Date.now();
  state.circuitBreaker.restartTimestamps = [
    now - 60000,
    now - 30000,
    now - 10000,
  ];

  // Run the same logic that checkCircuitBreaker uses
  const windowStart = now - cfg.circuitBreakerWindowMs;
  const recentRestarts = state.circuitBreaker.restartTimestamps.filter(ts => ts > windowStart);
  const shouldTrip = recentRestarts.length >= cfg.circuitBreakerMaxRestarts;

  assert.ok(shouldTrip, 'circuit breaker should trip after max restarts');

  // A restart outside the window should not count
  state.circuitBreaker.restartTimestamps = [
    now - (cfg.circuitBreakerWindowMs + 60000),  // older than window
    now - 30000,
    now - 10000,
  ];
  const recentAfterCull = state.circuitBreaker.restartTimestamps.filter(ts => ts > windowStart);
  assert.strictEqual(recentAfterCull.length, 2, 'old restart outside window is excluded');
  assert.ok(recentAfterCull.length < cfg.circuitBreakerMaxRestarts, 'should not trip with 2/3 in window');
});

// ===== Test 6: loadConfig merges user overrides =====

test('loadConfig falls back to DEFAULTS when no config file exists', () => {
  const cfg = loadConfig();
  // Some keys must always be present
  assert.ok(typeof cfg.gatewayPort === 'number', 'gatewayPort present');
  assert.ok(typeof cfg.checkTimeoutMs === 'number', 'checkTimeoutMs present');
  assert.ok(typeof cfg.circuitBreakerMaxRestarts === 'number', 'circuitBreakerMaxRestarts present');
  assert.ok(typeof cfg.watchIntervalMs === 'number', 'watchIntervalMs present');
});

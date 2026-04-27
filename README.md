# openclaw-watchdog

A watchdog and self-healer for [OpenClaw](https://github.com/openclaw/openclaw). Runs a health check, tries to fix what it finds, and keeps records so it can get smarter about when to fire alerts.

Works on Windows, macOS, and Linux. No dependencies beyond Node.js stdlib.

---

## What it does

Every time you run it, the watchdog:

1. Hits the OpenClaw gateway's `/health` endpoint
2. Checks available RAM and disk space
3. Scans recent OpenClaw logs for crashes
4. If something is wrong and you used `fix` mode, it climbs a fix ladder: wait-and-recheck, gateway restart, kill-and-restart, then give up and alert you
5. Records what happened in a log file so patterns emerge over time

Over many runs, it tracks whether its alerts actually predicted a real problem. If a "low memory" alert fires 40 times and the gateway never went down, the watchdog lowers its own memory threshold so it stops crying wolf.

---

## Why it exists

OpenClaw's gateway is a Node process. Like any long-running Node process, it occasionally crashes, gets OOM-killed, or hangs. Catching that at 3am and restarting it automatically beats waking up to a dead bot.

The "self-improving" angle is just empirical bookkeeping. It tracks whether it cried wolf (false positive) and nudges its own thresholds. No AI involved - just a sliding window and some arithmetic.

---

## Install

```bash
npm install -g openclaw-watchdog
```

Requires Node 18+ (uses `fs.statfs` for disk checks).

---

## Quick start

```bash
# One-shot check
openclaw-watchdog check

# Check and auto-fix if down
openclaw-watchdog fix

# Run as a daemon (checks every 5 minutes)
openclaw-watchdog watch

# See what it knows about your setup
openclaw-watchdog status

# Show learned incident patterns
openclaw-watchdog patterns

# After a manual fix, clear the circuit breaker
openclaw-watchdog reset
```

---

## Config file

Drop a `config.json` at `~/.openclaw-watchdog/config.json`. Every key is optional - omit the ones you don't need, and the defaults kick in.

```json
{
  "gatewayPort": 18789,
  "gatewayHost": "127.0.0.1",
  "healthPath": "/health",
  "checkTimeoutMs": 5000,
  "watchIntervalMs": 300000,
  "memoryAlertThresholdMb": 500,
  "diskAlertThresholdGb": 5,
  "circuitBreakerMaxRestarts": 3,
  "circuitBreakerWindowMs": 900000,
  "notifications": {
    "telegram": {
      "botToken": "use env var OW_TELEGRAM_BOT_TOKEN instead",
      "chatId": "use env var OW_TELEGRAM_CHAT_ID instead"
    },
    "discordWebhook": "https://discord.com/api/webhooks/...",
    "slackWebhook": "https://hooks.slack.com/services/...",
    "genericWebhook": "https://your-endpoint.example.com/hook"
  }
}
```

### Config keys explained

| Key | Default | What it does |
|-----|---------|--------------|
| `gatewayPort` | `18789` | Port OpenClaw gateway listens on |
| `gatewayHost` | `127.0.0.1` | Host to reach the gateway |
| `healthPath` | `/health` | Path to the health endpoint |
| `checkTimeoutMs` | `5000` | How long to wait for the gateway to respond |
| `watchIntervalMs` | `300000` | How often to check in daemon mode (ms) |
| `memoryAlertThresholdMb` | `500` | Alert if free RAM drops below this many MB |
| `diskAlertThresholdGb` | `5` | Alert if free disk drops below this many GB |
| `circuitBreakerMaxRestarts` | `3` | Max restarts allowed in one 15-minute window |
| `circuitBreakerWindowMs` | `900000` | The 15-minute window (in ms) for the circuit breaker |
| `learningWindowSamples` | `50` | How many samples to collect before re-evaluating a threshold |
| `falsePositiveToleranceRate` | `0.8` | If 80%+ of alerts were false positives, lower the threshold |
| `thresholdAdjustStep` | `0.1` | How much to adjust by each learning cycle (10%) |
| `patternSummaryEvery` | `100` | Write PATTERNS.md every N incidents |

### Notification env vars

Prefer env vars over putting tokens in config files:

| Env var | What it enables |
|---------|-----------------|
| `OW_TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `OW_TELEGRAM_CHAT_ID` | Telegram chat ID |
| `OW_DISCORD_WEBHOOK` | Discord webhook URL |
| `OW_SLACK_WEBHOOK` | Slack webhook URL |
| `OW_GENERIC_WEBHOOK` | Generic POST webhook URL |

---

## The fix ladder

When the gateway is down and you run `fix` mode, the watchdog tries fixes in order. It stops as soon as one works.

| Level | What it does |
|-------|--------------|
| **L1** | Waits 30 seconds and rechecks. Sometimes the gateway was mid-restart. |
| **L2** | Runs `openclaw gateway restart`. Waits 10 seconds, rechecks. |
| **L3** | Finds the process on the gateway port, kills it, then runs `openclaw gateway start`. Waits 12 seconds, rechecks. |
| **L4** | Gives up and fires a notification. Manual restart required. |

### Circuit breaker

If the watchdog restarts the gateway 3 times within 15 minutes and it's still not up, something is really wrong. At that point the watchdog trips the circuit breaker, switches to alert-only mode, and stops trying to fix things. This prevents a restart death loop.

To clear the circuit breaker after you've fixed the underlying problem:

```bash
openclaw-watchdog reset
```

---

## What "self-improving" actually means here

There's no machine learning here. Here's exactly what it does:

1. Every time a memory or disk alert fires, it records whether the gateway actually went down
2. After 50 samples of a given alert type, it looks at the ratio of real problems to false positives
3. If 80%+ were false positives, it lowers the threshold by 10% so that alert fires less often
4. It saves the adjusted threshold to `~/.openclaw-watchdog/learned.json`

So if your machine runs with 400MB free and the gateway never falls over at that level, the watchdog will eventually stop alerting you about it.

That's it. It counts things and adjusts one number. Nothing mystical.

---

## Files it writes

All files live in `~/.openclaw-watchdog/`:

| File | Contents |
|------|----------|
| `config.json` | Your config overrides |
| `learned.json` | Auto-tuned thresholds and sample windows |
| `state.json` | Circuit breaker state, counters, MTTR samples |
| `incidents.jsonl` | One JSON object per incident, one per line |
| `PATTERNS.md` | Summary of top incident types (written every 100 incidents) |

---

## Running tests

```bash
node --test tests/
```

No external test framework needed - uses Node's built-in test runner (Node 18+).

---

## License

MIT. Simon Paige, 2026.

/**
 * Structured logger with built-in secret redaction.
 *
 * Duck-type compatible with DSH's `ctx.logger` (`info`, `warn`, `error`) so
 * ported protocol modules work without modification while enforcing Red Line 1:
 * no bearer tokens, JWTs, refresh tokens, or API keys may ever appear in logs.
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 }

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const API_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g
const JSON_SECRET_RE = /("(?:accessToken|refreshToken|token|authorization|x-refresh-token|apiKey|key)"\s*:\s*")([^"]{6,})(")/gi

/**
 * Scrub credential-shaped substrings and any explicitly registered secrets
 * from a log message.
 *
 * @param {string} text
 * @param {Iterable<string>} [secrets]
 * @returns {string}
 */
export function redactSecrets(text, secrets) {
  let out = String(text ?? '')
  if (secrets !== undefined) {
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= 8 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]')
      }
    }
  }
  out = out.replace(BEARER_RE, '$1[REDACTED]')
  out = out.replace(JWT_RE, '[REDACTED_JWT]')
  out = out.replace(API_KEY_RE, '[REDACTED_KEY]')
  out = out.replace(JSON_SECRET_RE, '$1[REDACTED]$3')
  return out
}

function formatArgs(args) {
  return args.map((arg) => {
    if (arg instanceof Error) return arg.message
    if (typeof arg === 'string') return arg
    try {
      return JSON.stringify(arg)
    } catch {
      return String(arg)
    }
  }).join(' ')
}

/**
 * Create a redacting logger instance.
 *
 * @param {object} [options]
 * @param {string} [options.prefix]
 * @param {'debug'|'info'|'warn'|'error'} [options.level]
 * @param {boolean} [options.redact]
 * @param {(entry: { level: string, time: string, message: string }) => void} [options.sink]
 * @param {Set<string>} [options.secrets]
 */
export function createLogger(options = {}) {
  const prefix = typeof options.prefix === 'string' ? options.prefix : '[woolgathering]'
  const minLevel = LEVELS[options.level ?? 'info'] ?? LEVELS.info
  const shouldRedact = options.redact !== false
  const secrets = options.secrets instanceof Set ? options.secrets : new Set()
  const sink = typeof options.sink === 'function'
    ? options.sink
    : (entry) => {
        const line = `${entry.time} ${entry.level.toUpperCase()} ${entry.message}`
        if (entry.level === 'error') console.error(line)
        else if (entry.level === 'warn') console.warn(line)
        else console.log(line)
      }

  const emit = (level, args) => {
    if ((LEVELS[level] ?? 0) < minLevel) return
    const raw = prefix.length > 0 ? `${prefix} ${formatArgs(args)}` : formatArgs(args)
    const message = shouldRedact ? redactSecrets(raw, secrets) : raw
    sink({ level, time: new Date().toISOString(), message })
  }

  return {
    debug: (...args) => emit('debug', args),
    info: (...args) => emit('info', args),
    warn: (...args) => emit('warn', args),
    error: (...args) => emit('error', args),
    /** Register an opaque secret so it is scrubbed even if it does not look like a JWT. */
    registerSecret(value) {
      if (typeof value === 'string' && value.length >= 8) secrets.add(value)
    },
    child(scope) {
      const nextPrefix = prefix.length > 0 ? `${prefix}[${scope}]` : `[${scope}]`
      return createLogger({ prefix: nextPrefix, level: options.level, redact: shouldRedact, sink, secrets })
    }
  }
}

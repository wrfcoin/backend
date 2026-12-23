/**
 * Hides secrets that sit inside log text. maskSensitiveData in logger.ts works on
 * field names, so it can't see a token or a database password in a message.
 *
 * Every pattern stops at quotes and backslashes, so a JSON log line stays valid
 * JSON, and has a single place to start in a long run of text, so it stays fast.
 */

const REDACTED = '[REDACTED]';

const PATTERNS = [
  // JWT: three base64url parts
  [/(?<![\w-])eyJ[\w-]+\.eyJ[\w-]+\.[\w-]*/g, REDACTED],
  // user:password@ in a connection address; the host stays readable
  [/(:\/\/)[^\s"'\\/@]+@/g, `$1${REDACTED}@`],
  [/\b(Bearer )[^\s"'\\,}]+/gi, `$1${REDACTED}`],
  [
    /\b((?:password|passwd|passphrase|secret|api_?key|application_?key)[=:] ?)[^\s"'\\,}&]+/gi,
    `$1${REDACTED}`,
  ],
  // token=, access_token=; not "token: expired", which says what went wrong
  [/(?<![\w-])([\w-]*token=)[^\s"'\\,}&]+/gi, `$1${REDACTED}`],
  // mail address
  [/(?<![\w.+-])[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, REDACTED],
];

function maskSecretText(text) {
  return PATTERNS.reduce(
    (masked, [pattern, replacement]) => masked.replace(pattern, replacement),
    text,
  );
}

const MESSAGE = Symbol.for('message');

/** Last step of a winston format: masks the finished line. */
const maskLogLine = {
  transform(info) {
    if (typeof info[MESSAGE] === 'string') {
      info[MESSAGE] = maskSecretText(info[MESSAGE]);
    }
    return info;
  },
};

module.exports = { maskSecretText, maskLogLine };

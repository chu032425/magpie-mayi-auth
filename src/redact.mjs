const TOKEN_PATTERNS = [
  [/(Bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]"],
  [
    /((?:api[_-]?key|access[_-]?key(?:[_-]?secret)?|access[_-]?secret|token[_-]?id|secret)["']?\s*[=:]\s*["']?)[^\s&"',;)}\]}]+/gi,
    "$1[REDACTED]",
  ],
];

export function redactSecrets(value, secrets = []) {
  let text = value == null ? "" : String(value);
  const values = [...new Set(
    secrets.filter((secret) => typeof secret === "string" && secret.length >= 3),
  )].sort((left, right) => right.length - left.length);

  for (const secret of values) {
    text = text.split(secret).join("[REDACTED]");
  }

  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    text = text.replace(pattern, replacement);
  }

  return text;
}

export function truncateText(value, maxLength = 240) {
  const text = value == null ? "" : String(value).replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text;
  return `${text.slice(0, Math.max(0, maxLength - 1))}…`;
}

export function safeText(value, secrets = [], maxLength = 240) {
  return truncateText(redactSecrets(value, secrets), maxLength);
}

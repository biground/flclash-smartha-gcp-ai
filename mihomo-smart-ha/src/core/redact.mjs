/** Error text must never carry controller credentials across a public/storage boundary. */
export function redactCredentials(message, secret = '') {
  let text = String(message ?? 'Unknown error');
  if (secret) text = text.split(secret).join('[REDACTED]');
  return text.replace(/\bBearer\s+[^\s"'<>;,]+/gi, 'Bearer [REDACTED]');
}

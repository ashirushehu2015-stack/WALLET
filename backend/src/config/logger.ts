import winston from 'winston';

const SENSITIVE_KEY_PATTERN =
  /^(api-key|public-key|secret-key|vtpass_api_key|vtpass_public_key|vtpass_secret_key|rizpay_api_key|rizpay_secret_key|rizpay_webhook_secret|jwt_secret|authorization|x-paystack-signature|password|pin|currentpin|newpin|transactionpinhash)$/i;

/**
 * Recursively scrubs credential headers, secret keys, and raw VTpass/Paystack env secret values
 * from any string or object before it is written to logs.
 */
export function sanitizeForLogs(value: any, seen = new WeakSet()): any {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    let sanitized = value;
    const secretEnvVars = [
      process.env.VTPASS_API_KEY,
      process.env.VTPASS_PUBLIC_KEY,
      process.env.VTPASS_SECRET_KEY,
      process.env.PAYSTACK_SECRET_KEY,
      process.env.JWT_SECRET,
      process.env.RIZPAY_API_KEY,
      process.env.RIZPAY_SECRET_KEY,
      process.env.RIZPAY_WEBHOOK_SECRET,
    ];
    for (const secret of secretEnvVars) {
      if (secret && secret.trim().length >= 4) {
        const trimmed = secret.trim();
        sanitized = sanitized.split(trimmed).join('[REDACTED]');
      }
    }
    return sanitized;
  }

  if (typeof value !== 'object') {
    return value;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForLogs(item, seen));
  }

  const output: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      output[k] = '[REDACTED]';
    } else {
      output[k] = sanitizeForLogs(v, seen);
    }
  }
  return output;
}

const redactSecretsFormat = winston.format((info) => {
  if (typeof info.message === 'string') {
    info.message = sanitizeForLogs(info.message);
  }
  for (const key of Object.keys(info)) {
    if (key === 'level' || key === 'timestamp' || key === 'message') continue;
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      info[key] = '[REDACTED]';
    } else {
      info[key] = sanitizeForLogs(info[key]);
    }
  }
  return info;
});

export const logger = winston.createLogger({
  level: process.env.NODE_ENV === 'development' ? 'debug' : 'info',
  format: winston.format.combine(
    redactSecretsFormat(),
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        redactSecretsFormat(),
        winston.format.colorize(),
        winston.format.simple()
      ),
    }),
  ],
});


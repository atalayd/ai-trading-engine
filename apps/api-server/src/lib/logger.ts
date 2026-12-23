import pino from "pino";

export const logger = pino({
  level: process.env["LOG_LEVEL"] ?? "info",
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["set-cookie"]',
      'req.headers["x-api-key"]',
      'req.headers["x-clerk-auth-token"]',
      'res.headers["set-cookie"]',
      '*.apiKey',
      '*.apiKeyEncrypted',
      '*.secretKey',
      '*.secretKeyEncrypted',
      '*.password',
      '*.token',
    ],
    censor: "[redacted]",
  },
  transport:
    process.env["NODE_ENV"] !== "production"
      ? {
          target: "pino-pretty",
          options: { colorize: true, translateTime: "SYS:HH:MM:ss" },
        }
      : undefined,
});

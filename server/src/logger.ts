import pino, { type Logger } from 'pino';
import type { AppConfig } from './config';

export type { Logger };

export function createLogger(config: AppConfig): Logger {
  const pretty = config.logPretty && config.env !== 'test';
  return pino({
    level: config.logLevel,
    base: { service: 'incidentdeck', pid: process.pid },
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'res.headers["set-cookie"]',
        'password',
        'passwordHash',
        'token',
        'csrfToken',
        'apiKey',
      ],
      censor: '[redacted]',
    },
    ...(pretty
      ? {
          transport: {
            target: 'pino-pretty',
            options: { colorize: true, translateTime: 'SYS:HH:MM:ss', ignore: 'pid,hostname,service' },
          },
        }
      : {}),
  });
}

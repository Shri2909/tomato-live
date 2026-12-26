import { pino, type DestinationStream, type Logger } from 'pino';

/** The tracking stream may carry its token in the URL, so it is cut out of logs. */
export const scrubUrl = (url: string) =>
  /\/track\/?\?/i.test(url)
    ? // The whole query: a parameter name can be percent-encoded and still be read as "token".
      url.replace(/\?.*$/s, '?[redacted]')
    : url.replace(/([?&]token=)[^&]*/gi, '$1[redacted]');

export function createLogger(level: string, destination?: DestinationStream): Logger {
  return pino(
    {
      level,
      redact: ['req.headers.authorization', 'req.headers["x-signature"]', 'password', '*.password', 'apiKey', '*.apiKey'],
      serializers: {
        req: (req: { method: string; url: string; ip?: string }) => ({
          method: req.method,
          url: scrubUrl(req.url),
          ip: req.ip,
        }),
      },
    },
    destination,
  );
}

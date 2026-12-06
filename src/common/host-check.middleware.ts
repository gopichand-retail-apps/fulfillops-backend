import type { NextFunction, Request, RequestHandler, Response } from 'express';

const DEFAULT_ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;
const DNS_HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV6_LITERAL_PATTERN = /^\[[0-9a-f:]+\]$/;
const HOST_HEADER_HOST_PATTERN =
  /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/;

function isValidPortNumber(portText: string | undefined): boolean {
  if (portText === undefined) return true;
  const port = Number(portText);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function isValidAllowedHostToken(token: string): boolean {
  if (IPV6_LITERAL_PATTERN.test(token)) return true;
  return DNS_HOSTNAME_PATTERN.test(token);
}

export function parseAllowedHosts(
  rawAllowedHosts: string | undefined,
): ReadonlySet<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_HOSTS);
  if (rawAllowedHosts === undefined || rawAllowedHosts.trim() === '') {
    return allowed;
  }

  for (const segment of rawAllowedHosts.split(',')) {
    const normalized = segment.trim().toLowerCase();
    if (!normalized || !isValidAllowedHostToken(normalized)) {
      throw new Error(
        `Invalid FULFILLOPS_ALLOWED_HOSTS entry: "${segment.trim()}"`,
      );
    }
    allowed.add(normalized);
  }

  return allowed;
}

export function extractHostHostname(
  rawHeader: string | undefined,
): string | null {
  if (typeof rawHeader !== 'string') return null;
  const trimmed = rawHeader.trim().toLowerCase();
  if (!trimmed) return null;

  const match = HOST_HEADER_HOST_PATTERN.exec(trimmed);
  if (!match || !isValidPortNumber(match[2])) return null;

  const hostname = match[1];
  if (!isValidAllowedHostToken(hostname)) return null;
  return hostname;
}

export function createHostCheckMiddleware(
  allowedHosts: ReadonlySet<string>,
): RequestHandler {
  return (request: Request, response: Response, next: NextFunction): void => {
    const rawHost =
      typeof request.headers.host === 'string'
        ? request.headers.host
        : undefined;
    const hostname = extractHostHostname(rawHost);

    if (hostname !== null && allowedHosts.has(hostname)) {
      next();
      return;
    }

    response.status(421);
    response.setHeader('Cache-Control', 'no-store');
    response.json({ code: 'HOST_NOT_ALLOWED' });
  };
}

import type { NextFunction, Request, Response } from 'express';
import {
  createHostCheckMiddleware,
  extractHostHostname,
  parseAllowedHosts,
} from './host-check.middleware';

function createMockResponse() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: unknown;
  const response = {
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return response;
    },
    status(code: number) {
      statusCode = code;
      return response;
    },
    json(payload: unknown) {
      body = payload;
      return response;
    },
  };
  return {
    response: response as unknown as Response,
    read: () => ({ statusCode, headers, body }),
  };
}

describe('host-check middleware (FUL-R5)', () => {
  it('allows loopback hosts by default and validates FULFILLOPS_ALLOWED_HOSTS at startup', () => {
    const defaults = parseAllowedHosts(undefined);
    expect([...defaults].sort()).toEqual(['127.0.0.1', '[::1]', 'localhost']);

    const extended = parseAllowedHosts(' fulfillops.local , ops.internal ');
    expect(extended.has('fulfillops.local')).toBe(true);
    expect(extended.has('ops.internal')).toBe(true);

    expect(() => parseAllowedHosts('*')).toThrow('FULFILLOPS_ALLOWED_HOSTS');
    expect(() => parseAllowedHosts('*.example.com')).toThrow(
      'FULFILLOPS_ALLOWED_HOSTS',
    );
    expect(() => parseAllowedHosts('fulfillops.local,')).toThrow(
      'FULFILLOPS_ALLOWED_HOSTS',
    );
    expect(() => parseAllowedHosts('http://fulfillops.local')).toThrow(
      'FULFILLOPS_ALLOWED_HOSTS',
    );
    expect(() => parseAllowedHosts('fulfillops.local:5202')).toThrow(
      'FULFILLOPS_ALLOWED_HOSTS',
    );
  });

  it('extracts normalized hostnames and rejects malformed Host headers', () => {
    expect(extractHostHostname('localhost:5212')).toBe('localhost');
    expect(extractHostHostname('127.0.0.1')).toBe('127.0.0.1');
    expect(extractHostHostname('[::1]:5202')).toBe('[::1]');
    expect(extractHostHostname('[::1]')).toBe('[::1]');
    expect(extractHostHostname('localhost:99999')).toBeNull();
    expect(extractHostHostname('localhost, evil.example')).toBeNull();
    expect(extractHostHostname('user@localhost')).toBeNull();
    expect(extractHostHostname(undefined)).toBeNull();
  });

  it('returns 421 HOST_NOT_ALLOWED with no-store on disallowed Host and passes allowed hosts', () => {
    const middleware = createHostCheckMiddleware(
      parseAllowedHosts('warehouse.local'),
    );

    for (const allowedHost of [
      '127.0.0.1:5202',
      'localhost:5212',
      '[::1]:5202',
      'warehouse.local:8443',
    ]) {
      const next = jest.fn() as unknown as NextFunction;
      const mock = createMockResponse();
      middleware(
        { headers: { host: allowedHost } } as Request,
        mock.response,
        next,
      );
      expect(next).toHaveBeenCalledTimes(1);
    }

    for (const disallowedHost of [
      'evil.example',
      'evil.example:5202',
      'localhost, evil.example',
      '',
    ]) {
      const next = jest.fn() as unknown as NextFunction;
      const mock = createMockResponse();
      middleware(
        { headers: { host: disallowedHost } } as Request,
        mock.response,
        next,
      );
      expect(next).not.toHaveBeenCalled();
      expect(mock.read()).toEqual({
        statusCode: 421,
        headers: { 'cache-control': 'no-store' },
        body: { code: 'HOST_NOT_ALLOWED' },
      });
    }
  });
});

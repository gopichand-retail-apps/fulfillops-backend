import { BadRequestException, Controller, Get } from '@nestjs/common';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readSummary(body: unknown): {
  openOrders: number;
  requestId: string;
} {
  if (!isRecord(body) || !isRecord(body.data)) {
    throw new Error('Summary response does not match the API envelope.');
  }
  const openOrders = body.data.openOrders;
  const requestId = body.requestId;
  if (typeof openOrders !== 'number' || typeof requestId !== 'string') {
    throw new Error('Summary response fields have invalid types.');
  }
  return { openOrders, requestId };
}

export function readErrorCode(body: unknown): string {
  if (!isRecord(body) || typeof body.code !== 'string') {
    throw new Error('Error response does not include a code.');
  }
  return body.code;
}

export function readData(body: unknown): unknown {
  if (!isRecord(body) || !Object.hasOwn(body, 'data')) {
    throw new Error('Response does not include a data field.');
  }
  return body.data;
}

export function readDataRecord(body: unknown): Record<string, unknown> {
  const data = readData(body);
  if (!isRecord(data)) throw new Error('Response data is not an object.');
  return data;
}

export function readOrderList(body: unknown): Array<Record<string, unknown>> {
  const data = readData(body);
  if (!Array.isArray(data) || !data.every(isRecord)) {
    throw new Error('Response data is not an order list.');
  }
  return data;
}

export function readStringProperty(value: unknown, key: string): string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Expected an object response.');
  }
  const property: unknown = Reflect.get(value, key);
  if (typeof property !== 'string') {
    throw new Error(`Expected string response field: ${key}`);
  }
  return property;
}

@Controller('__test')
export class ExceptionFilterTestController {
  @Get('internal-error')
  throwInternalError(): never {
    throw new Error('Private implementation detail');
  }

  @Get('string-error')
  throwStringError(): never {
    throw new BadRequestException('Malformed request.');
  }

  @Get('details-error')
  throwDetailsError(): never {
    throw new BadRequestException({
      code: 'FIELD_INVALID',
      message: 'One or more fields are invalid.',
      details: ['field-a', 42, 'field-b'],
    });
  }

  @Get('fallback-error')
  throwFallbackError(): never {
    throw new BadRequestException({ details: [] });
  }
}

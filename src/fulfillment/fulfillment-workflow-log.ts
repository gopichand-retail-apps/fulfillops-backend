import type { FulfillmentAction } from './domain/order';

export function logWorkflowEvent(
  eventName: string,
  requestId: string,
  action: FulfillmentAction,
  status: string,
): void {
  process.stdout.write(
    `${JSON.stringify({
      timestamp: new Date().toISOString(),
      level: eventName.endsWith('.failed') ? 'WARN' : 'INFO',
      service: 'fulfillops-api',
      environment: process.env.NODE_ENV ?? 'development',
      eventName,
      requestId,
      outcome: eventName.endsWith('.failed') ? 'failure' : 'success',
      metadata: { action, orderStatus: status },
    })}\n`,
  );
}

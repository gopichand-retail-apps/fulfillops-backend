import { Inject, Module, OnModuleDestroy } from '@nestjs/common';
import { DemoAuthController } from '../auth/demo-auth.controller';
import { DemoSessionService } from '../auth/demo-session.service';
import { InMemoryOrderRepository } from './data/order.repository';
import type { OrderRepository } from './data/order.repository';
import { SqliteOrderRepository } from './data/sqlite-order.repository';
import { resolveStorageConfig } from './data/storage-config';
import { resolveWarehouseTimeZone } from './domain/warehouse-day';
import { FulfillmentController } from './fulfillment.controller';
import { FulfillmentService } from './fulfillment.service';
import type { FulfillmentOptions } from './fulfillment.service';
import { FULFILLMENT_OPTIONS, ORDER_REPOSITORY } from './fulfillment.tokens';

@Module({
  controllers: [DemoAuthController, FulfillmentController],
  providers: [
    DemoSessionService,
    FulfillmentService,
    {
      provide: ORDER_REPOSITORY,
      useFactory: (): OrderRepository => {
        const defaultTimeZone = resolveWarehouseTimeZone(
          process.env.WAREHOUSE_TIME_ZONE,
        );
        const storage = resolveStorageConfig();
        if (storage.mode === 'sqlite') {
          return new SqliteOrderRepository(storage.dbFile);
        }
        return new InMemoryOrderRepository(undefined, { defaultTimeZone });
      },
    },
    {
      provide: FULFILLMENT_OPTIONS,
      useFactory: (): FulfillmentOptions => ({}),
    },
  ],
})
export class FulfillmentModule implements OnModuleDestroy {
  constructor(
    @Inject(ORDER_REPOSITORY) private readonly orders: OrderRepository,
  ) {}

  onModuleDestroy(): void {
    const closable = this.orders as { close?: () => void };
    if (typeof closable.close === 'function') {
      closable.close();
    }
  }
}

import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { DemoSessionService } from '../auth/demo-session.service';
import {
  ListOrdersQueryDto,
  WarehouseScopeQueryDto,
} from './dto/list-orders-query.dto';
import { PerformOrderActionDto } from './dto/perform-order-action.dto';
import { FulfillmentService } from './fulfillment.service';

type RequestWithId = {
  requestId: string;
  headers: { cookie?: string };
};

@Controller()
export class FulfillmentController {
  constructor(
    private readonly fulfillment: FulfillmentService,
    private readonly sessions: DemoSessionService,
  ) {}

  @Get('summary')
  getSummary(
    @Req() request: RequestWithId,
    @Query() query: WarehouseScopeQueryDto,
  ) {
    const session = this.sessions.sessionForRequest(request.headers.cookie);
    return this.success(
      request,
      this.fulfillment.getSummary(session, query.warehouseId),
    );
  }

  @Get('orders')
  getOrders(@Req() request: RequestWithId, @Query() query: ListOrdersQueryDto) {
    const session = this.sessions.sessionForRequest(request.headers.cookie);
    return this.success(request, this.fulfillment.listOrders(query, session));
  }

  @Get('orders/:id')
  getOrder(@Req() request: RequestWithId, @Param('id') orderId: string) {
    const session = this.sessions.sessionForRequest(request.headers.cookie);
    return this.success(request, this.fulfillment.getOrder(orderId, session));
  }

  @Get('returns')
  getReturns(
    @Req() request: RequestWithId,
    @Query() query: WarehouseScopeQueryDto,
  ) {
    const session = this.sessions.sessionForRequest(request.headers.cookie);
    return this.success(
      request,
      this.fulfillment.getReturns(session, query.warehouseId),
    );
  }

  @Post('orders/:id/actions')
  performAction(
    @Req() request: RequestWithId,
    @Param('id') orderId: string,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() action: PerformOrderActionDto,
  ) {
    const session = this.sessions.sessionForRequest(request.headers.cookie);
    const result = this.fulfillment.performAction({
      orderId,
      warehouseId: session.warehouseId,
      memberId: session.memberId,
      role: session.role,
      idempotencyKey,
      action,
      requestId: request.requestId,
    });
    return this.success(request, result);
  }

  private success<T>(request: RequestWithId, data: T) {
    return { data, requestId: request.requestId };
  }
}

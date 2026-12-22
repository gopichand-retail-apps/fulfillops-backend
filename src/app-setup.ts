import { INestApplication, ValidationPipe } from '@nestjs/common';
import { json } from 'express';
import helmet from 'helmet';
import { apiCorsOptions } from './common/api-cors.config';
import { ApiExceptionFilter } from './common/api-exception.filter';
import {
  createHostCheckMiddleware,
  parseAllowedHosts,
} from './common/host-check.middleware';
import { requestContextMiddleware } from './common/request-context.middleware';

export function configureFulfillOpsApp(
  app: INestApplication,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const allowedHosts = parseAllowedHosts(env.FULFILLOPS_ALLOWED_HOSTS);

  app.use(createHostCheckMiddleware(allowedHosts));
  app.use(json({ limit: '16kb' }));
  app.use(helmet());
  app.use(requestContextMiddleware);
  app.setGlobalPrefix('api/v1');
  app.enableCors(apiCorsOptions);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(new ApiExceptionFilter());
}

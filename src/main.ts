import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { configureFulfillOpsApp } from './app-setup';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create(AppModule, { bodyParser: false });
  configureFulfillOpsApp(app);

  const port = Number(process.env.PORT ?? 5202);
  await app.listen(port, '127.0.0.1');
}

void bootstrap();

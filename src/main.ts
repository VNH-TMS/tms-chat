import { NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  app.enableCors({
    origin: process.env.CORS_ORIGIN?.split(',').map((o) => o.trim()) ?? '*',
    credentials: true,
  });

  app.useWebSocketAdapter(new IoAdapter(app));

  const port = parseInt(process.env.PORT ?? '3050', 10);
  await app.listen(port);
  console.log(`tms-chat running on :${port}`);
}
bootstrap();
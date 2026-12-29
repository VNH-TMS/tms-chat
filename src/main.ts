import { NestFactory } from '@nestjs/core';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { createAdapter } from '@socket.io/redis-adapter';
import { ServerOptions } from 'socket.io';
import { AppModule } from './app.module';
import { RedisService } from './redis/redis.service';

/**
 * Custom Socket.IO adapter that uses the Redis pub/sub adapter.
 *
 * The Redis adapter is configured at the Server level (before any
 * namespace is created) so that ALL namespaces share the same
 * distributed adapter. This avoids the NestJS v11 issue where
 * afterInit() receives a Namespace wrapper instead of the raw Server.
 */
class RedisIoAdapter extends IoAdapter {
  constructor(
    app: ReturnType<typeof NestFactory.create> extends Promise<infer T> ? T : never,
    private readonly redisService: RedisService,
  ) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions) {
    const server = super.createIOServer(port, options);

    const pubClient = this.redisService.getPublisher().duplicate();
    const subClient = this.redisService.getSocketIoSubscriber();

    server.adapter(createAdapter(pubClient, subClient));
    return server;
  }
}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  const defaultCorsOrigins = [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:3002',
    'https://app.clound.io.vn',
    'https://admin.clound.io.vn',
  ];
  const configuredOrigins = (process.env.CORS_ORIGIN ?? '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.enableCors({
    origin: configuredOrigins.length > 0 ? configuredOrigins : defaultCorsOrigins,
    credentials: true,
  });

  // Get the RedisService that was created during module initialization.
  const redisService = app.get(RedisService);
  app.useWebSocketAdapter(new RedisIoAdapter(app, redisService));

  const port = parseInt(process.env.PORT ?? '3050', 10);
  await app.listen(port);
  console.log(`tms-chat running on :${port}`);
}
bootstrap();
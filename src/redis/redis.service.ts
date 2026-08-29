import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private publisher: Redis;
  private subscriber: Redis;

  constructor(private configService: ConfigService) {}

  async onModuleInit() {
    const redisUrl = this.redisUrl();

    this.publisher = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    this.subscriber = new Redis(redisUrl, { maxRetriesPerRequest: 3 });

    this.publisher.on('connect', () =>
      this.logger.log('Redis publisher connected'),
    );
    this.subscriber.on('connect', () =>
      this.logger.log('Redis subscriber connected'),
    );
    this.publisher.on('error', (err) =>
      this.logger.error('Redis publisher error', err),
    );
    this.subscriber.on('error', (err) =>
      this.logger.error('Redis subscriber error', err),
    );
  }

  async onModuleDestroy() {
    await this.publisher?.quit();
    await this.subscriber?.quit();
  }

  getPublisher(): Redis {
    return this.publisher;
  }

  getSubscriber(): Redis {
    return this.subscriber;
  }

  private redisUrl(): string {
    const configuredUrl = this.configService.get<string>('REDIS_URL');
    if (configuredUrl) return configuredUrl;

    const host = this.configService.get<string>('REDIS_HOST', 'localhost');
    const port = this.configService.get<number>('REDIS_PORT', 6379);
    const database = this.configService.get<number>('REDIS_DB', 0);
    const password = this.configService.get<string>('REDIS_PASSWORD');
    const credentials = password ? `:${encodeURIComponent(password)}@` : '';

    return `redis://${credentials}${host}:${port}/${database}`;
  }

  async publish(channel: string, message: string): Promise<void> {
    await this.publisher.publish(channel, message);
  }

  async subscribe(
    channel: string,
    callback: (message: string) => void,
  ): Promise<void> {
    await this.subscriber.subscribe(channel);
    this.subscriber.on('message', (ch, msg) => {
      if (ch === channel) {
        callback(msg);
      }
    });
  }
}
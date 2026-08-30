import { Injectable, OnModuleInit, OnModuleDestroy, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);

  /** General-purpose publisher (also used by Socket.IO adapter). */
  private publisher: Redis;

  /**
   * Dedicated subscriber for the Socket.IO Redis adapter.
   * MUST NOT be shared with application-level subscriptions
   * (e.g. group events) because ioredis puts a connection into
   * subscriber mode once `.subscribe()` is called, making it
   * unusable for regular commands.
   */
  private socketIoSubscriber: Redis;

  /**
   * Dedicated subscriber for application-level PubSub
   * (group events, etc.). Separate from the Socket.IO adapter
   * subscriber so they don't interfere with each other.
   */
  private appSubscriber: Redis;

  constructor(private configService: ConfigService) {}

  async onModuleInit() {
    const redisUrl = this.redisUrl();

    this.publisher = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });
    this.socketIoSubscriber = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });
    this.appSubscriber = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      lazyConnect: false,
    });

    this.publisher.on('connect', () =>
      this.logger.log('Redis publisher connected'),
    );
    this.socketIoSubscriber.on('connect', () =>
      this.logger.log('Redis Socket.IO subscriber connected'),
    );
    this.appSubscriber.on('connect', () =>
      this.logger.log('Redis app subscriber connected'),
    );
    this.publisher.on('error', (err) =>
      this.logger.error('Redis publisher error', err),
    );
    this.socketIoSubscriber.on('error', (err) =>
      this.logger.error('Redis Socket.IO subscriber error', err),
    );
    this.appSubscriber.on('error', (err) =>
      this.logger.error('Redis app subscriber error', err),
    );
  }

  async onModuleDestroy() {
    await this.publisher?.quit();
    await this.socketIoSubscriber?.quit();
    await this.appSubscriber?.quit();
  }

  /** Publisher connection — shared safely (never enters subscribe mode). */
  getPublisher(): Redis {
    return this.publisher;
  }

  /**
   * Dedicated Socket.IO adapter subscriber.
   * The adapter will call `.subscribe()` internally, so this
   * connection must NOT be used for anything else.
   */
  getSocketIoSubscriber(): Redis {
    return this.socketIoSubscriber;
  }

  /**
   * Dedicated subscriber for application-level PubSub channels
   * (group.created, group.member.added, etc.).
   */
  getAppSubscriber(): Redis {
    return this.appSubscriber;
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

  /**
   * Subscribe to a Redis PubSub channel using the dedicated app subscriber.
   * Safe to call multiple times for different channels.
   */
  async subscribe(
    channel: string,
    callback: (message: string) => void,
  ): Promise<void> {
    await this.appSubscriber.subscribe(channel);
    this.appSubscriber.on('message', (ch, msg) => {
      if (ch === channel) {
        callback(msg);
      }
    });
  }
}
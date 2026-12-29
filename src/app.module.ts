import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { InternalSecretGuard } from './auth/internal-secret.guard';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { ChatController } from './chat/chat.controller';
import { ChatGateway } from './chat/chat.gateway';
import { ChatService } from './chat/chat.service';
import { AttachmentStorageService } from './chat/attachment-storage.service';
import { PrismaModule } from './prisma/prisma.module';
import { RedisModule } from './redis/redis.module';
import { GroupEventListenerService } from './events/group-event-listener.service';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    RedisModule,
  ],
  controllers: [AppController, ChatController],
  providers: [AppService, ChatService, AttachmentStorageService, ChatGateway, GroupEventListenerService, { provide: APP_GUARD, useClass: InternalSecretGuard }],
})
export class AppModule {}

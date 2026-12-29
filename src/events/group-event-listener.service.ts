import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  GroupCreatedEvent,
  MemberAddedEvent,
  MemberRemovedEvent,
} from './group-events.types';

@Injectable()
export class GroupEventListenerService implements OnModuleInit {
  private readonly logger = new Logger(GroupEventListenerService.name);

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
  ) {}

  async onModuleInit() {
    await this.subscribeToGroupEvents();
    this.logger.log('Group event listener initialized');
  }

  private async subscribeToGroupEvents() {
    // Use the dedicated app subscriber — NOT the Socket.IO subscriber.
    const subscriber = this.redis.getAppSubscriber();

    await subscriber.subscribe('group.created');
    await subscriber.subscribe('group.member.added');
    await subscriber.subscribe('group.member.removed');

    subscriber.on('message', async (channel: string, message: string) => {
      try {
        const data = JSON.parse(message);

        switch (channel) {
          case 'group.created':
            await this.handleGroupCreated(data as GroupCreatedEvent);
            break;
          case 'group.member.added':
            await this.handleMemberAdded(data as MemberAddedEvent);
            break;
          case 'group.member.removed':
            await this.handleMemberRemoved(data as MemberRemovedEvent);
            break;
          default:
            this.logger.warn(`Unknown channel: ${channel}`);
        }
      } catch (error) {
        this.logger.error(`Failed to process message from ${channel}`, error);
      }
    });
  }

  private async handleGroupCreated(event: GroupCreatedEvent) {
    const { groupId, name, createdBy } = event;

    try {
      // Check if room already exists
      const existing = await this.prisma.chatRoom.findUnique({
        where: { groupId },
      });

      if (existing) {
        this.logger.log(`Chat room already exists for group ${groupId}`);
        return;
      }

      // Create room
      await this.prisma.chatRoom.create({
        data: {
          name: name,
          roomType: 'group',
          groupId: groupId,
          createdBy: createdBy,
          members: {
            create: {
              userId: createdBy,
              role: 'admin',
            },
          },
        },
      });

      this.logger.log(`Created chat room for group ${groupId}`);
    } catch (error) {
      this.logger.error(`Failed to create chat room for group ${groupId}`, error);
    }
  }

  private async handleMemberAdded(event: MemberAddedEvent) {
    const { groupId, userId } = event;

    try {
      const room = await this.prisma.chatRoom.findUnique({
        where: { groupId },
      });

      if (!room) {
        this.logger.warn(
          `Chat room not found for group ${groupId}, will be created by group.created event`,
        );
        return;
      }

      // Check if already member
      const existing = await this.prisma.chatRoomMember.findFirst({
        where: { roomId: room.id, userId },
      });

      if (existing) {
        // Re-activate if previously left
        if (existing.leftAt) {
          await this.prisma.chatRoomMember.update({
            where: { id: existing.id },
            data: { leftAt: null },
          });
          this.logger.log(`Re-activated user ${userId} in room ${room.id}`);
        } else {
          this.logger.log(`User ${userId} already active in room ${room.id}`);
        }
      } else {
        // Add new member
        await this.prisma.chatRoomMember.create({
          data: {
            roomId: room.id,
            userId: userId,
            role: 'member',
          },
        });
        this.logger.log(`Added user ${userId} to room ${room.id}`);
      }
    } catch (error) {
      this.logger.error(
        `Failed to add user ${userId} to chat room for group ${groupId}`,
        error,
      );
    }
  }

  private async handleMemberRemoved(event: MemberRemovedEvent) {
    const { groupId, userId } = event;

    try {
      const room = await this.prisma.chatRoom.findUnique({
        where: { groupId },
      });

      if (!room) {
        this.logger.warn(`Chat room not found for group ${groupId}`);
        return;
      }

      // Soft delete - set leftAt
      const result = await this.prisma.chatRoomMember.updateMany({
        where: { roomId: room.id, userId, leftAt: null },
        data: { leftAt: new Date() },
      });

      if (result.count > 0) {
        this.logger.log(`Removed user ${userId} from room ${room.id}`);
      } else {
        this.logger.log(`User ${userId} not found or already left room ${room.id}`);
      }
    } catch (error) {
      this.logger.error(
        `Failed to remove user ${userId} from chat room for group ${groupId}`,
        error,
      );
    }
  }
}
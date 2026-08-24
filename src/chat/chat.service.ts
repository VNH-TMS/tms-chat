import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ChatMessage, ChatRoom, ChatRoomMember } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface AuthenticatedUser {
  id: string;
  name: string;
}

export interface RoomResponse {
  id: string;
  name: string;
  roomType: string;
  groupId: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  memberCount: number;
  lastMessage: {
    id: string;
    content: string;
    senderId: string;
    senderName: string | null;
    createdAt: Date;
  } | null;
}

export interface MessageResponse {
  id: string;
  roomId: string;
  senderId: string;
  senderName: string | null;
  content: string;
  messageType: string;
  isEdited: boolean;
  editedAt: Date | null;
  createdAt: Date;
}

@Injectable()
export class ChatService {
  constructor(private readonly prisma: PrismaService) {}

  async listRooms(userId: string): Promise<RoomResponse[]> {
    const memberships = await this.prisma.chatRoomMember.findMany({
      where: { userId, leftAt: null },
      include: {
        room: {
          include: {
            _count: { select: { members: { where: { leftAt: null } } } },
            messages: {
              where: { deletedAt: null },
              orderBy: { createdAt: 'desc' },
              take: 1,
              select: {
                id: true,
                content: true,
                senderId: true,
                senderName: true,
                createdAt: true,
              },
            },
          },
        },
      },
      orderBy: { room: { updatedAt: 'desc' } },
    });

    return memberships.map(({ room }) => this.toRoomResponse(room));
  }

  async getRoom(userId: string, roomId: string): Promise<RoomResponse> {
    await this.requireActiveMember(userId, roomId);
    const room = await this.prisma.chatRoom.findUnique({
      where: { id: roomId },
      include: {
        _count: { select: { members: { where: { leftAt: null } } } },
        messages: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { id: true, content: true, senderId: true, senderName: true, createdAt: true },
        },
      },
    });
    if (!room) throw new NotFoundException('Chat room not found');
    return this.toRoomResponse(room);
  }

  async createCustomRoom(
    user: AuthenticatedUser,
    name: unknown,
    memberIds: unknown,
  ): Promise<RoomResponse> {
    const safeName = this.requireText(name, 'Room name', 255);
    const requestedIds = Array.isArray(memberIds)
      ? memberIds.filter((id): id is string => typeof id === 'string')
      : [];
    const uniqueMemberIds = [...new Set([user.id, ...requestedIds])];

    const room = await this.prisma.$transaction(async (tx) => {
      const created = await tx.chatRoom.create({
        data: {
          name: safeName,
          roomType: 'custom',
          createdBy: user.id,
          members: {
            create: uniqueMemberIds.map((userId) => ({
              userId,
              role: userId === user.id ? 'admin' : 'member',
            })),
          },
        },
      });
      return created;
    });

    return this.getRoom(user.id, room.id);
  }

  async listMessages(
    userId: string,
    roomId: string,
    cursor?: string,
    limit = 50,
  ): Promise<{ messages: MessageResponse[]; nextCursor: string | null }> {
    await this.requireActiveMember(userId, roomId);
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const rows = await this.prisma.chatMessage.findMany({
      where: { roomId, deletedAt: null },
      orderBy: { createdAt: 'desc' },
      take: safeLimit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > safeLimit;
    const messages = rows
      .slice(0, safeLimit)
      .reverse()
      .map(this.toMessageResponse);
    return {
      messages,
      nextCursor: hasMore ? (rows[safeLimit - 1]?.id ?? null) : null,
    };
  }

  async createMessage(
    user: AuthenticatedUser,
    roomId: string,
    content: unknown,
  ): Promise<MessageResponse> {
    await this.requireActiveMember(user.id, roomId);
    const safeContent = this.requireText(content, 'Message', 4000);

    const message = await this.prisma.$transaction(async (tx) => {
      const created = await tx.chatMessage.create({
        data: {
          roomId,
          senderId: user.id,
          senderName: user.name,
          content: safeContent,
        },
      });
      await tx.chatRoom.update({
        where: { id: roomId },
        data: { updatedAt: created.createdAt },
      });
      return created;
    });
    return this.toMessageResponse(message);
  }

  async markRoomJoined(userId: string, roomId: string): Promise<void> {
    await this.requireActiveMember(userId, roomId);
  }

  async isRoomMember(userId: string, roomId: string): Promise<boolean> {
    const membership = await this.prisma.chatRoomMember.findFirst({
      where: { roomId, userId, leftAt: null },
      select: { id: true },
    });
    return membership !== null;
  }

  private async requireActiveMember(
    userId: string,
    roomId: string,
  ): Promise<ChatRoomMember> {
    const membership = await this.prisma.chatRoomMember.findFirst({
      where: { roomId, userId, leftAt: null },
    });
    if (!membership) {
      throw new ForbiddenException('You are not a member of this chat room');
    }
    return membership;
  }

  private requireText(
    value: unknown,
    label: string,
    maxLength: number,
  ): string {
    if (typeof value !== 'string') {
      throw new BadRequestException(`${label} must be a string`);
    }
    const text = value.trim();
    if (!text) throw new BadRequestException(`${label} is required`);
    if (text.length > maxLength) {
      throw new BadRequestException(
        `${label} must not exceed ${maxLength} characters`,
      );
    }
    return text;
  }

  private toRoomResponse(
    room: ChatRoom & {
      _count: { members: number };
      messages: Pick<
        ChatMessage,
        'id' | 'content' | 'senderId' | 'senderName' | 'createdAt'
      >[];
    },
  ): RoomResponse {
    const lastMessage = room.messages[0] ?? null;
    return {
      id: room.id,
      name: room.name,
      roomType: room.roomType,
      groupId: room.groupId,
      createdBy: room.createdBy,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      memberCount: room._count.members,
      lastMessage,
    };
  }

  private toMessageResponse = (message: ChatMessage): MessageResponse => ({
    id: message.id,
    roomId: message.roomId,
    senderId: message.senderId,
    senderName: message.senderName,
    content: message.content,
    messageType: message.messageType,
    isEdited: message.isEdited,
    editedAt: message.editedAt,
    createdAt: message.createdAt,
  });
}

import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ChatAttachment, ChatMessage, ChatRoom, ChatRoomMember } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AttachmentStorageService, UploadedAttachmentFile } from './attachment-storage.service';

export interface AuthenticatedUser {
  id: string;
  name: string;
}

export interface ReadReceiptUser {
  userId: string;
  userName: string;
  readAt: Date;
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
  unreadCount: number;
  mutedUntil: Date | null;
  /** Direct rooms only: the other participant from the caller's perspective. */
  peerUserId?: string | null;
  peerName?: string | null;
  /** Name to render for the caller (peer name for direct rooms). */
  displayName?: string;
}

interface DirectPeer {
  peerUserId: string | null;
  peerName: string | null;
}

/** Metadata stored in chat_rooms.name for direct rooms (no schema change). */
interface DirectRoomMeta {
  t: 'dm';
  u: Record<string, string>;
}

const DIRECT_ROOM_TYPE = 'direct';
const DIRECT_NAME_MAX = 80;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AttachmentResponse {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  isImage: boolean;
  isAudio: boolean;
  url: string;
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
  readBy?: ReadReceiptUser[];
  attachments?: AttachmentResponse[];
}

@Injectable()
export class ChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: AttachmentStorageService,
  ) {}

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

    // Calculate unread counts for each room
    const unreadCounts = await Promise.all(
      memberships.map(async (membership) => {
        const count = await this.prisma.chatMessage.count({
          where: {
            roomId: membership.roomId,
            deletedAt: null,
            senderId: { not: userId },
            createdAt: { gt: membership.joinedAt },
            readBy: { none: { userId } },
          },
        });
        return { roomId: membership.roomId, count };
      }),
    );

    const unreadMap = new Map(
      unreadCounts.map(({ roomId, count }) => [roomId, count]),
    );

    const peers = await this.resolveDirectPeers(
      userId,
      memberships.map(({ room }) => room),
    );

    return memberships.map(({ room, mutedUntil }) =>
      this.toRoomResponse(room, unreadMap.get(room.id) ?? 0, peers.get(room.id), mutedUntil),
    );
  }

  /**
   * Create (or reuse) the 1-1 direct room between the caller and target user.
   * Concurrency-safe: a transaction-scoped advisory lock keyed by the sorted
   * user pair serialises concurrent requests for the same pair.
   */
  async getOrCreateDirectRoom(
    user: AuthenticatedUser,
    targetUserId: unknown,
    targetUserName: unknown,
  ): Promise<{ room: RoomResponse; created: boolean; memberIds: string[] }> {
    if (typeof targetUserId !== 'string' || !targetUserId.trim()) {
      throw new BadRequestException('targetUserId is required');
    }
    const targetId = targetUserId.trim();
    if (!UUID_PATTERN.test(targetId)) {
      throw new BadRequestException('targetUserId must be a valid UUID');
    }
    if (targetId.toLowerCase() === user.id.toLowerCase()) {
      throw new BadRequestException('You cannot start a direct chat with yourself');
    }
    const targetName =
      typeof targetUserName === 'string' && targetUserName.trim()
        ? targetUserName.trim().slice(0, DIRECT_NAME_MAX)
        : null;
    const selfName = user.name.slice(0, DIRECT_NAME_MAX);
    const pair = [user.id, targetId].sort();
    const lockKey = `chat:direct:${pair[0]}:${pair[1]}`;

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}::text))`;

      const existing = await tx.chatRoom.findFirst({
        where: {
          roomType: DIRECT_ROOM_TYPE,
          groupId: null,
          members: {
            some: { userId: user.id },
            every: { userId: { in: pair } },
          },
          AND: [{ members: { some: { userId: targetId } } }],
        },
        orderBy: { createdAt: 'asc' },
        include: { members: { select: { userId: true } } },
      });

      if (existing) {
        // Re-open memberships for anyone who had left the conversation.
        await tx.chatRoomMember.updateMany({
          where: { roomId: existing.id, userId: { in: pair }, leftAt: { not: null } },
          data: { leftAt: null },
        });
        // Refresh stored display names (best effort, keeps known names).
        const meta = this.parseDirectMeta(existing.name);
        const names: Record<string, string> = { ...(meta?.u ?? {}) };
        names[user.id] = selfName;
        if (targetName) names[targetId] = targetName;
        const nextName = this.buildDirectName(names, user.id, targetId);
        if (nextName !== existing.name) {
          await tx.chatRoom.update({
            where: { id: existing.id },
            data: { name: nextName, updatedAt: existing.updatedAt },
          });
        }
        return { roomId: existing.id, created: false };
      }

      const names: Record<string, string> = { [user.id]: selfName };
      if (targetName) names[targetId] = targetName;
      const created = await tx.chatRoom.create({
        data: {
          name: this.buildDirectName(names, user.id, targetId),
          roomType: DIRECT_ROOM_TYPE,
          groupId: null,
          createdBy: user.id,
          members: {
            create: pair.map((memberId) => ({ userId: memberId, role: 'member' })),
          },
        },
      });
      return { roomId: created.id, created: true };
    });

    const room = await this.getRoom(user.id, result.roomId);
    return { room, created: result.created, memberIds: pair };
  }

  async getRoom(userId: string, roomId: string): Promise<RoomResponse> {
    const membership = await this.requireActiveMember(userId, roomId);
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

    const unreadCount = await this.prisma.chatMessage.count({
      where: {
        roomId,
        deletedAt: null,
        senderId: { not: userId },
        createdAt: { gt: membership.joinedAt },
        readBy: { none: { userId } },
      },
    });

    const peers = await this.resolveDirectPeers(userId, [room]);
    return this.toRoomResponse(room, unreadCount, peers.get(room.id), membership.mutedUntil);
  }

  async setRoomMute(
    userId: string,
    roomId: string,
    durationRaw: unknown,
  ): Promise<{ mutedUntil: Date | null }> {
    await this.requireActiveMember(userId, roomId);
    const duration = typeof durationRaw === 'string' ? durationRaw.trim() : '';
    let mutedUntil: Date | null;
    if (duration === 'off') {
      mutedUntil = null;
    } else if (duration === '1h') {
      mutedUntil = new Date(Date.now() + 60 * 60 * 1000);
    } else if (duration === '8h') {
      mutedUntil = new Date(Date.now() + 8 * 60 * 60 * 1000);
    } else if (duration === '24h') {
      mutedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
    } else if (duration === 'forever') {
      mutedUntil = new Date('9999-12-31T23:59:59.999Z');
    } else {
      throw new BadRequestException(
        'Invalid mute duration. Allowed: 1h, 8h, 24h, forever, off',
      );
    }

    await this.prisma.chatRoomMember.updateMany({
      where: { roomId, userId, leftAt: null },
      data: { mutedUntil },
    });

    return { mutedUntil };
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
      include: {
        readBy: {
          select: { userId: true, userName: true, readAt: true },
          orderBy: { readAt: 'asc' },
        },
        attachments: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    const hasMore = rows.length > safeLimit;
    const messages = rows
      .slice(0, safeLimit)
      .reverse()
      .map((msg) => this.toMessageResponse(msg, msg.readBy, msg.attachments));
    return {
      messages,
      nextCursor: hasMore ? (rows[safeLimit - 1]?.id ?? null) : null,
    };
  }

  async createMessage(
    user: AuthenticatedUser,
    roomId: string,
    content: unknown,
    mentionUserIdsRaw?: unknown,
  ): Promise<MessageResponse> {
    await this.requireActiveMember(user.id, roomId);
    const safeContent = this.requireText(content, 'Message', 4000);
    const mentionUserIds = await this.validateMentionIds(roomId, mentionUserIdsRaw);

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

    void this.dispatchChatWebPush(
      user,
      roomId,
      safeContent,
      message.id,
      mentionUserIds,
    );

    return this.toMessageResponse(message);
  }

  private async validateMentionIds(
    roomId: string,
    raw: unknown,
  ): Promise<string[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) return [];
    const candidateIds = [
      ...new Set(
        raw
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter((id) => UUID_PATTERN.test(id)),
      ),
    ];
    if (candidateIds.length === 0) return [];
    const activeMembers = await this.prisma.chatRoomMember.findMany({
      where: { roomId, leftAt: null, userId: { in: candidateIds } },
      select: { userId: true },
    });
    return activeMembers.map((m) => m.userId);
  }

  async createAttachmentMessage(
    user: AuthenticatedUser,
    roomId: string,
    file: UploadedAttachmentFile,
    caption?: unknown,
  ): Promise<MessageResponse> {
    await this.requireActiveMember(user.id, roomId);
    const stored = this.storage.validateAndStore(file);
    const safeCaption =
      typeof caption === 'string' && caption.trim()
        ? caption.trim().slice(0, 2000)
        : '';
    const content =
      safeCaption ||
      (stored.isImage
        ? '[Hình ảnh]'
        : stored.isAudio
          ? '[Tin nhắn thoại]'
          : stored.safeName);

    let createdMessage: ChatMessage;
    let createdAttachment: ChatAttachment;
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const msg = await tx.chatMessage.create({
          data: {
            roomId,
            senderId: user.id,
            senderName: user.name,
            content,
            messageType: stored.isImage
              ? 'image'
              : stored.isAudio
                ? 'audio'
                : 'file',
          },
        });
        const att = await tx.chatAttachment.create({
          data: {
            messageId: msg.id,
            roomId,
            uploadedBy: user.id,
            originalName: stored.safeName,
            mimeType: stored.mimeType,
            sizeBytes: file.size,
            storageKey: stored.storageKey,
            iv: stored.iv,
            authTag: stored.authTag,
          },
        });
        await tx.chatRoom.update({
          where: { id: roomId },
          data: { updatedAt: msg.createdAt },
        });
        return { msg, att };
      });
      createdMessage = result.msg;
      createdAttachment = result.att;
    } catch (error) {
      this.storage.removeQuietly(stored.storageKey);
      throw error;
    }

    const pushBody = stored.isImage
      ? `Đã gửi một hình ảnh${safeCaption ? `: ${safeCaption}` : ''}`
      : stored.isAudio
        ? 'Đã gửi tin nhắn thoại'
        : `Đã gửi tệp: ${stored.safeName}`;
    void this.dispatchChatWebPush(user, roomId, pushBody, createdMessage.id);

    return this.toMessageResponse(createdMessage, [], [createdAttachment]);
  }

  async getAttachmentForUser(
    userId: string,
    attachmentId: string,
  ): Promise<{
    buffer: Buffer;
    mimeType: string;
    originalName: string;
    isImage: boolean;
  }> {
    if (!UUID_PATTERN.test(attachmentId)) {
      throw new BadRequestException('Invalid attachment ID');
    }
    const attachment = await this.prisma.chatAttachment.findUnique({
      where: { id: attachmentId },
    });
    if (!attachment) {
      throw new NotFoundException('Attachment not found');
    }
    // Enforce strict room membership before decrypting or streaming bytes
    await this.requireActiveMember(userId, attachment.roomId);
    const buffer = this.storage.readDecrypted(
      attachment.storageKey,
      attachment.iv,
      attachment.authTag,
    );
    return {
      buffer,
      mimeType: attachment.mimeType,
      originalName: attachment.originalName,
      isImage: attachment.mimeType.startsWith('image/'),
    };
  }

  private async dispatchChatWebPush(
    sender: AuthenticatedUser,
    roomId: string,
    content: string,
    messageId: string,
    mentionUserIds: string[] = [],
  ): Promise<void> {
    const notifUrl = (
      process.env.NOTIFICATION_SERVICE_URL || 'http://tms-notification:3040'
    ).replace(/\/$/, '');
    const internalSecret = process.env.INTERNAL_SECRET || '';
    if (!internalSecret) return;

    try {
      const room = await this.prisma.chatRoom.findUnique({
        where: { id: roomId },
        select: {
          name: true,
          roomType: true,
          groupId: true,
          members: {
            where: { leftAt: null, userId: { not: sender.id } },
            select: { userId: true, mutedUntil: true },
          },
        },
      });
      if (!room || room.members.length === 0) return;

      const now = Date.now();
      const mentionSet = new Set(mentionUserIds);
      const normalRecipients: string[] = [];
      const mentionOverrideRecipients: string[] = [];

      for (const member of room.members) {
        const isMuted =
          member.mutedUntil !== null && member.mutedUntil.getTime() > now;
        if (!isMuted) {
          normalRecipients.push(member.userId);
        } else if (mentionSet.has(member.userId)) {
          // Mention (@username) overrides room mute
          mentionOverrideRecipients.push(member.userId);
        }
      }

      if (normalRecipients.length === 0 && mentionOverrideRecipients.length === 0) {
        return;
      }

      const isDirect = room.roomType === 'direct';
      const normalTitle = isDirect
        ? `Tin nhắn mới từ ${sender.name}`
        : `${room.name} • ${sender.name}`;
      const mentionTitle = `${sender.name} đã nhắc đến bạn trong ${isDirect ? 'tin nhắn riêng' : room.name}`;
      const body = content.length > 120 ? `${content.slice(0, 117)}...` : content;
      const url = `/chat?roomId=${encodeURIComponent(roomId)}`;

      const sendBatch = async (userIds: string[], title: string, suffix: string) => {
        if (userIds.length === 0) return;
        await fetch(`${notifUrl}/notifications/push/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': internalSecret,
          },
          body: JSON.stringify({
            userIds,
            title,
            body,
            url,
            tag: `chat-${roomId}-${messageId}-${suffix}`,
          }),
        });
      };

      await Promise.all([
        sendBatch(normalRecipients, normalTitle, 'n'),
        sendBatch(mentionOverrideRecipients, mentionTitle, 'm'),
      ]);
    } catch {
      // Never block chat delivery if background push fails
    }
  }

  async markRoomJoined(userId: string, roomId: string): Promise<void> {
    await this.requireActiveMember(userId, roomId);
  }

  /**
   * Mark all unread messages in a room as read by the given user.
   * Returns the list of message IDs that were newly marked as read,
   * along with the senders of those messages (so we can notify them).
   */
  async markRoomAsRead(
    user: AuthenticatedUser,
    roomId: string,
  ): Promise<{
    markedMessageIds: string[];
    affectedSenderIds: string[];
    reader: ReadReceiptUser;
  }> {
    await this.requireActiveMember(user.id, roomId);

    // Find messages in this room that:
    // 1. Are not sent by this user (don't need to "read" own messages)
    // 2. Have not been read by this user yet
    const unreadMessages = await this.prisma.chatMessage.findMany({
      where: {
        roomId,
        deletedAt: null,
        senderId: { not: user.id },
        readBy: { none: { userId: user.id } },
      },
      select: { id: true, senderId: true },
    });

    if (unreadMessages.length === 0) {
      return {
        markedMessageIds: [],
        affectedSenderIds: [],
        reader: { userId: user.id, userName: user.name, readAt: new Date() },
      };
    }

    const now = new Date();

    // Create read receipts for all unread messages
    await this.prisma.chatMessageRead.createMany({
      data: unreadMessages.map((msg) => ({
        messageId: msg.id,
        userId: user.id,
        userName: user.name,
        readAt: now,
      })),
      skipDuplicates: true,
    });

    const markedMessageIds = unreadMessages.map((msg) => msg.id);
    const affectedSenderIds = [
      ...new Set(unreadMessages.map((msg) => msg.senderId)),
    ];

    return {
      markedMessageIds,
      affectedSenderIds,
      reader: { userId: user.id, userName: user.name, readAt: now },
    };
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

  /**
   * Resolve the "other participant" for each direct room from the caller's
   * perspective. Uses member rows (peer id) first, then the best available
   * name source: the peer's latest message (verified sender name), the stored
   * room metadata, and finally a legacy "DM: a & b" room name.
   */
  private async resolveDirectPeers(
    userId: string,
    rooms: Pick<ChatRoom, 'id' | 'name' | 'roomType' | 'createdBy'>[],
  ): Promise<Map<string, DirectPeer>> {
    const result = new Map<string, DirectPeer>();
    const directRooms = rooms.filter((room) => room.roomType === DIRECT_ROOM_TYPE);
    if (directRooms.length === 0) return result;
    const roomIds = directRooms.map((room) => room.id);

    const [members, peerMessages] = await Promise.all([
      this.prisma.chatRoomMember.findMany({
        where: { roomId: { in: roomIds }, userId: { not: userId } },
        select: { roomId: true, userId: true },
        orderBy: { joinedAt: 'asc' },
      }),
      this.prisma.chatMessage.findMany({
        where: {
          roomId: { in: roomIds },
          senderId: { not: userId },
          senderName: { not: null },
          deletedAt: null,
        },
        orderBy: { createdAt: 'desc' },
        distinct: ['roomId'],
        select: { roomId: true, senderId: true, senderName: true },
      }),
    ]);

    const peerIdByRoom = new Map<string, string>();
    for (const member of members) {
      if (!peerIdByRoom.has(member.roomId)) {
        peerIdByRoom.set(member.roomId, member.userId);
      }
    }
    const messageByRoom = new Map(peerMessages.map((msg) => [msg.roomId, msg]));

    for (const room of directRooms) {
      const meta = this.parseDirectMeta(room.name);
      let peerUserId = peerIdByRoom.get(room.id) ?? null;
      if (!peerUserId && meta) {
        peerUserId = Object.keys(meta.u).find((id) => id !== userId) ?? null;
      }
      const message = messageByRoom.get(room.id);
      let peerName: string | null = null;
      if (message?.senderName && (!peerUserId || message.senderId === peerUserId)) {
        peerName = message.senderName;
      }
      if (!peerName && meta && peerUserId) {
        peerName = meta.u[peerUserId] ?? null;
      }
      if (!peerName && !meta) {
        peerName = this.peerNameFromLegacyName(room, userId);
      }
      result.set(room.id, { peerUserId, peerName });
    }
    return result;
  }

  private parseDirectMeta(name: string): DirectRoomMeta | null {
    if (!name.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(name) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        (parsed as DirectRoomMeta).t === 'dm' &&
        (parsed as DirectRoomMeta).u &&
        typeof (parsed as DirectRoomMeta).u === 'object'
      ) {
        const users: Record<string, string> = {};
        for (const [id, value] of Object.entries((parsed as DirectRoomMeta).u)) {
          if (typeof value === 'string' && value.trim()) users[id] = value;
        }
        return { t: 'dm', u: users };
      }
    } catch {
      // Not JSON metadata — fall through.
    }
    return null;
  }

  /** Build the JSON metadata name, shrinking names to fit VARCHAR(255). */
  private buildDirectName(
    names: Record<string, string>,
    selfId: string,
    targetId: string,
  ): string {
    let limit = DIRECT_NAME_MAX;
    while (limit >= 0) {
      const users: Record<string, string> = {};
      for (const id of [selfId, targetId]) {
        const value = names[id]?.slice(0, limit);
        if (value) users[id] = value;
      }
      const serialized = JSON.stringify({ t: 'dm', u: users });
      if (serialized.length <= 255) return serialized;
      limit -= 10;
    }
    return JSON.stringify({ t: 'dm', u: {} });
  }

  private peerNameFromLegacyName(
    room: Pick<ChatRoom, 'name' | 'createdBy'>,
    userId: string,
  ): string | null {
    const match = /^DM:\s*(.+?)\s*&\s*(.+)$/.exec(room.name);
    if (!match) return null;
    // Legacy format is "DM: <creator> & <target>".
    const name = room.createdBy === userId ? match[2] : match[1];
    return name.trim() || null;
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
    unreadCount = 0,
    peer?: DirectPeer,
    mutedUntil: Date | null = null,
  ): RoomResponse {
    const lastMessage = room.messages[0] ?? null;
    if (room.roomType === DIRECT_ROOM_TYPE) {
      const displayName = peer?.peerName || 'Direct message';
      return {
        id: room.id,
        name: displayName,
        roomType: room.roomType,
        groupId: room.groupId,
        createdBy: room.createdBy,
        createdAt: room.createdAt,
        updatedAt: room.updatedAt,
        memberCount: room._count.members,
        lastMessage,
        unreadCount,
        mutedUntil,
        peerUserId: peer?.peerUserId ?? null,
        peerName: peer?.peerName ?? null,
        displayName,
      };
    }
    return {
      id: room.id,
      name: room.name,
      displayName: room.name,
      roomType: room.roomType,
      groupId: room.groupId,
      createdBy: room.createdBy,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      memberCount: room._count.members,
      lastMessage,
      unreadCount,
      mutedUntil,
    };
  }

  private toMessageResponse = (
    message: ChatMessage,
    readBy?: ReadReceiptUser[],
    attachments?: ChatAttachment[],
  ): MessageResponse => ({
    id: message.id,
    roomId: message.roomId,
    senderId: message.senderId,
    senderName: message.senderName,
    content: message.content,
    messageType: message.messageType,
    isEdited: message.isEdited,
    editedAt: message.editedAt,
    createdAt: message.createdAt,
    readBy: readBy ?? [],
    attachments: (attachments ?? []).map((att) => ({
      id: att.id,
      originalName: att.originalName,
      mimeType: att.mimeType,
      sizeBytes: att.sizeBytes,
      isImage: att.mimeType.startsWith('image/'),
      isAudio: att.mimeType.startsWith('audio/'),
      url: `/api/chat/attachments/${att.id}`,
    })),
  });
}



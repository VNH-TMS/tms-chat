import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import type { Server, Socket } from 'socket.io';
import { AuthenticatedUser, ChatService, ReadReceiptUser } from './chat.service';
import { verifyChatSocketTicket } from './chat-ticket';

interface JoinRoomPayload {
  roomId?: unknown;
}

interface SendMessagePayload {
  roomId?: unknown;
  content?: unknown;
  mentionUserIds?: unknown;
}

interface TypingPayload {
  roomId?: unknown;
  isTyping?: unknown;
}

interface MarkReadPayload {
  roomId?: unknown;
}

const DEFAULT_CORS_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'https://app.clound.io.vn',
  'https://admin.clound.io.vn',
];
const CONFIGURED_CORS_ORIGINS = (process.env.CORS_ORIGIN ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

@WebSocketGateway({
  namespace: '/chat',
  cors: {
    origin:
      CONFIGURED_CORS_ORIGINS.length > 0
        ? CONFIGURED_CORS_ORIGINS
        : DEFAULT_CORS_ORIGINS,
    credentials: true,
  },
})
export class ChatGateway implements OnGatewayConnection {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private readonly chatService: ChatService,
  ) {}

  handleConnection(client: Socket) {
    const secret = process.env.CHAT_SOCKET_TICKET_SECRET;
    const ticket = client.handshake.auth?.ticket;
    const user =
      typeof secret === 'string' && secret.length >= 32
        ? verifyChatSocketTicket(ticket, secret)
        : null;

    if (!user) {
      client.disconnect(true);
      return;
    }

    client.data.user = user;
    client.join(this.userRoom(user.id));
  }

  @SubscribeMessage('chat:join-room')
  async joinRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomPayload,
  ) {
    const user = this.requireUser(client);
    const roomId = this.roomIdFrom(payload);
    if (!user || !roomId) return { ok: false, error: 'Invalid request' };

    const allowed = await this.chatService.isRoomMember(user.id, roomId);
    if (!allowed) return { ok: false, error: 'Room access denied' };

    await client.join(this.roomName(roomId));
    return { ok: true, roomId };
  }

  @SubscribeMessage('chat:leave-room')
  async leaveRoom(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: JoinRoomPayload,
  ) {
    const user = this.requireUser(client);
    const roomId = this.roomIdFrom(payload);
    if (!user || !roomId) return { ok: false, error: 'Invalid request' };

    client.leave(this.roomName(roomId));
    return { ok: true, roomId };
  }

  broadcastMessage(
    message: Awaited<ReturnType<ChatService['createMessage']>>,
  ): void {
    this.server.to(this.roomName(message.roomId)).emit('chat:message', message);
  }

  /**
   * Make every connected socket of the given users join a chat room channel
   * (used when a direct room is created or reopened) and notify them.
   */
  attachUsersToRoom(roomId: string, userIds: string[]): void {
    for (const userId of userIds) {
      this.server.in(this.userRoom(userId)).socketsJoin(this.roomName(roomId));
      this.server.to(this.userRoom(userId)).emit('chat:room-updated', { roomId });
    }
  }

  broadcastReadReceipt(
    roomId: string,
    messageIds: string[],
    reader: ReadReceiptUser,
    affectedSenderIds: string[],
  ): void {
    // Emit to the room so all connected clients can update read receipts
    this.server.to(this.roomName(roomId)).emit('chat:messages-read', {
      roomId,
      messageIds,
      reader,
    });
  }

  @SubscribeMessage('chat:send-message')
  async sendMessage(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SendMessagePayload,
  ) {
    const user = this.requireUser(client);
    const roomId = this.roomIdFrom(payload);
    if (!user || !roomId) return { ok: false, error: 'Invalid request' };

    try {
      const message = await this.chatService.createMessage(
        user,
        roomId,
        payload?.content,
        payload?.mentionUserIds,
      );
      this.broadcastMessage(message);
      return { ok: true, message };
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Unable to send message';
      return { ok: false, error: reason };
    }
  }

  @SubscribeMessage('chat:typing')
  async typing(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: TypingPayload,
  ) {
    const user = this.requireUser(client);
    const roomId = this.roomIdFrom(payload);
    if (!user || !roomId || typeof payload?.isTyping !== 'boolean') return;

    const allowed = await this.chatService.isRoomMember(user.id, roomId);
    if (!allowed) return;

    client.to(this.roomName(roomId)).emit('chat:typing', {
      roomId,
      userId: user.id,
      userName: user.name,
      isTyping: payload.isTyping,
    });
  }

  @SubscribeMessage('chat:mark-read')
  async markRead(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: MarkReadPayload,
  ) {
    const user = this.requireUser(client);
    const roomId = this.roomIdFrom(payload);
    if (!user || !roomId) return { ok: false, error: 'Invalid request' };

    try {
      const result = await this.chatService.markRoomAsRead(user, roomId);
      if (result.markedMessageIds.length > 0) {
        this.broadcastReadReceipt(
          roomId,
          result.markedMessageIds,
          result.reader,
          result.affectedSenderIds,
        );
      }
      return { ok: true, markedCount: result.markedMessageIds.length };
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : 'Unable to mark as read';
      return { ok: false, error: reason };
    }
  }

  private requireUser(client: Socket): AuthenticatedUser | null {
    const user = client.data.user as AuthenticatedUser | undefined;
    if (!user?.id || !user.name) {
      client.disconnect(true);
      return null;
    }
    return user;
  }

  private roomIdFrom(
    payload: JoinRoomPayload | SendMessagePayload | TypingPayload | MarkReadPayload,
  ): string | null {
    const roomId = payload?.roomId;
    return typeof roomId === 'string' && roomId.trim() ? roomId.trim() : null;
  }

  private roomName(roomId: string) {
    return `chat:room:${roomId}`;
  }

  private userRoom(userId: string) {
    return `chat:user:${userId}`;
  }
}

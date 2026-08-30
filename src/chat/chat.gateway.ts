import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import type { Server, Socket } from 'socket.io';
import { RedisService } from '../redis/redis.service';
import { verifyChatSocketTicket } from './chat-ticket';
import { AuthenticatedUser, ChatService } from './chat.service';

interface JoinRoomPayload {
  roomId?: unknown;
}

interface SendMessagePayload {
  roomId?: unknown;
  content?: unknown;
}

interface TypingPayload {
  roomId?: unknown;
  isTyping?: unknown;
}

@WebSocketGateway({
  namespace: '/chat',
  cors: {
    origin:
      process.env.CORS_ORIGIN?.split(',').map((origin) => origin.trim()) ?? '*',
    credentials: true,
  },
})
export class ChatGateway implements OnGatewayConnection, OnGatewayInit {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);

  constructor(
    private readonly chatService: ChatService,
    private readonly redisService: RedisService,
  ) {}

  afterInit(server: Server): void {
    // Use dedicated connections for the Socket.IO adapter.
    // The publisher can be duplicated safely (never in subscribe mode).
    // The Socket.IO subscriber is a DEDICATED connection that is
    // NOT shared with the application-level group event listener.
    const pubClient = this.redisService.getPublisher().duplicate();
    const subClient = this.redisService.getSocketIoSubscriber();

    server.adapter(createAdapter(pubClient, subClient));
    this.logger.log('Socket.IO Redis adapter configured');
  }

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

  private requireUser(client: Socket): AuthenticatedUser | null {
    const user = client.data.user as AuthenticatedUser | undefined;
    if (!user?.id || !user.name) {
      client.disconnect(true);
      return null;
    }
    return user;
  }

  private roomIdFrom(
    payload: JoinRoomPayload | SendMessagePayload | TypingPayload,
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

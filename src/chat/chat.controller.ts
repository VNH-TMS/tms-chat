import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { AuthenticatedUser, ChatService } from './chat.service';

interface CreateRoomBody {
  name?: unknown;
  memberIds?: unknown;
}

interface CreateMessageBody {
  content?: unknown;
}

@Controller('api/chat')
export class ChatController {
  constructor(private readonly chatService: ChatService) {}

  @Get('rooms')
  listRooms(@Headers() headers: Record<string, string | string[] | undefined>) {
    return this.chatService.listRooms(this.userFromHeaders(headers).id);
  }

  @Post('rooms')
  createRoom(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: CreateRoomBody,
  ) {
    return this.chatService.createCustomRoom(
      this.userFromHeaders(headers),
      body?.name,
      body?.memberIds,
    );
  }

  @Get('rooms/:roomId/messages')
  listMessages(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('roomId') roomId: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number.parseInt(limit, 10) : 50;
    return this.chatService.listMessages(
      this.userFromHeaders(headers).id,
      roomId,
      cursor,
      Number.isFinite(parsedLimit) ? parsedLimit : 50,
    );
  }

  @Post('rooms/:roomId/messages')
  async createMessage(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('roomId') roomId: string,
    @Body() body: CreateMessageBody,
  ) {
    const message = await this.chatService.createMessage(
      this.userFromHeaders(headers).id,
      roomId,
      body?.content,
    );
    return message;
  }

  @Get('socket-ticket')
  createSocketTicket(
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const user = this.userFromHeaders(headers);
    const expiresAt = Date.now() + 60_000;
    const payload = `${user.id}:${user.name}:${expiresAt}`;
    const signature = createHmac('sha256', this.ticketSecret())
      .update(payload)
      .digest('hex');
    return { ticket: `${payload}:${signature}`, expiresAt };
  }

  static verifySocketTicket(ticket: unknown, secret: string): AuthenticatedUser | null {
    if (typeof ticket !== 'string') return null;
    const parts = ticket.split(':');
    if (parts.length < 4) return null;
    const signature = parts.pop();
    const expiresAtRaw = parts.pop();
    const name = parts.pop();
    const id = parts.pop();
    if (!id || !name || !expiresAtRaw || !signature) return null;

    const expiresAt = Number(expiresAtRaw);
    if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return null;

    const payload = `${id}:${name}:${expiresAtRaw}`;
    const expected = createHmac('sha256', secret).update(payload).digest('hex');
    const receivedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (
      receivedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
      return null;
    }
    return { id, name };
  }

  private userFromHeaders(
    headers: Record<string, string | string[] | undefined>,
  ): AuthenticatedUser {
    const id = this.headerValue(headers['x-user-id']);
    const name = this.headerValue(headers['x-user-name']);
    if (!id || !name) {
      throw new BadRequestException('Missing authenticated user context');
    }
    return { id, name: name.slice(0, 255) };
  }

  private headerValue(value: string | string[] | undefined): string | null {
    const text = Array.isArray(value) ? value[0] : value;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  }

  private ticketSecret(): string {
    const secret = process.env.CHAT_SOCKET_TICKET_SECRET;
    if (!secret || secret.length < 32) {
      throw new BadRequestException('Chat socket ticket service is not configured');
    }
    return secret;
  }
}
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { createHmac } from 'node:crypto';
import { ChatGateway } from './chat.gateway';
import { AuthenticatedUser, ChatService } from './chat.service';
import type { UploadedAttachmentFile } from './attachment-storage.service';

interface CreateRoomBody {
  name?: unknown;
  memberIds?: unknown;
}

interface CreateMessageBody {
  content?: unknown;
  mentionUserIds?: unknown;
}

interface MuteRoomBody {
  duration?: unknown;
}

interface CreateDirectRoomBody {
  targetUserId?: unknown;
  targetUserName?: unknown;
}

@Controller('api/chat')
export class ChatController {
  constructor(
    private readonly chatService: ChatService,
    private readonly chatGateway: ChatGateway,
  ) {}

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

  @Post('rooms/direct')
  async createDirectRoom(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Body() body: CreateDirectRoomBody,
  ) {
    const { room, memberIds } = await this.chatService.getOrCreateDirectRoom(
      this.userFromHeaders(headers),
      body?.targetUserId,
      body?.targetUserName,
    );
    // Subscribe already-connected sockets of both users so real-time delivery
    // works immediately for a newly created / reopened conversation.
    this.chatGateway.attachUsersToRoom(room.id, memberIds);
    return room;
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
      this.userFromHeaders(headers),
      roomId,
      body?.content,
      body?.mentionUserIds,
    );
    this.chatGateway.broadcastMessage(message);
    return message;
  }

  @Post('rooms/:roomId/mute')
  muteRoom(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('roomId') roomId: string,
    @Body() body: MuteRoomBody,
  ) {
    return this.chatService.setRoomMute(
      this.userFromHeaders(headers).id,
      roomId,
      body?.duration,
    );
  }

  @Post('rooms/:roomId/attachments')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 25 * 1024 * 1024 },
    }),
  )
  async uploadAttachment(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('roomId') roomId: string,
    @UploadedFile() file: UploadedAttachmentFile,
    @Body('caption') caption?: string,
  ) {
    const message = await this.chatService.createAttachmentMessage(
      this.userFromHeaders(headers),
      roomId,
      file,
      caption,
    );
    this.chatGateway.broadcastMessage(message);
    return message;
  }

  @Get('attachments/:attachmentId')
  async downloadAttachment(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('attachmentId') attachmentId: string,
    @Res() res: Response,
  ) {
    const user = this.userFromHeaders(headers);
    const file = await this.chatService.getAttachmentForUser(
      user.id,
      attachmentId,
    );
    const encodedName = encodeURIComponent(file.originalName);
    res.setHeader('Content-Type', file.mimeType);
    res.setHeader(
      'Content-Disposition',
      `${file.isImage ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.send(file.buffer);
  }

  @Post('rooms/:roomId/read')
  async markRoomAsRead(
    @Headers() headers: Record<string, string | string[] | undefined>,
    @Param('roomId') roomId: string,
  ) {
    const user = this.userFromHeaders(headers);
    const result = await this.chatService.markRoomAsRead(user, roomId);
    if (result.markedMessageIds.length > 0) {
      this.chatGateway.broadcastReadReceipt(
        roomId,
        result.markedMessageIds,
        result.reader,
        result.affectedSenderIds,
      );
    }
    return { ok: true, markedCount: result.markedMessageIds.length };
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
      throw new BadRequestException(
        'Chat socket ticket service is not configured',
      );
    }
    return secret;
  }
}

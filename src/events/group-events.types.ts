export interface GroupCreatedEvent {
  groupId: string;
  name: string;
  createdBy: string;
  createdAt: string;
}

export interface MemberAddedEvent {
  groupId: string;
  userId: string;
  addedBy: string;
  addedAt: string;
}

export interface MemberRemovedEvent {
  groupId: string;
  userId: string;
  removedBy: string;
  removedAt: string;
}
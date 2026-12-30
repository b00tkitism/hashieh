import { recordId } from '@affine/realtime/records';
import { Injectable } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

import type { MailDeliveryRow } from '../../models';

type Receipt = (
  ticketId: string,
  status: 'sent' | 'failed' | 'revoked'
) => Promise<void>;

type Check = (
  accountId: string,
  ticketId: string,
  email: string
) => Promise<boolean>;

/** Authorization and account cancellations differ from template failures,
 * quota refusals, transport errors or an authorization outage. */
export function recordMailStatus(
  status: string,
  lastErrorCode: string | null
): 'revoked' | 'failed' | 'sent' | undefined {
  switch (status) {
    case 'sent':
      return 'sent';
    case 'failed':
      return 'failed';
    case 'canceled':
      return lastErrorCode === 'quota_commit_failed' ? 'failed' : 'revoked';
    case 'skipped':
      return lastErrorCode === 'record_access_changed' ||
        lastErrorCode === 'disabled_recipient'
        ? 'revoked'
        : 'failed';
    default:
      return undefined;
  }
}

export function recordMailKey(ticketId: string) {
  return 'record-activity:' + ticketId;
}

/** Installed by the authenticated record-ticket service at startup.
 * Nothing may leave a worker without current authorization. */
@Injectable()
export class RecordMailPolicy {
  private check?: Check;
  private receipt?: Receipt;
  constructor(private readonly db: PrismaClient) {}
  register(check: Check, receipt?: Receipt) {
    if (this.check)
      throw new Error('Record delivery policy already registered');
    this.check = check;
    this.receipt = receipt;
    return () => {
      if (this.check === check) {
        this.check = undefined;
        this.receipt = undefined;
      }
    };
  }
  /** Native cancellation and quarantine can withdraw a worker lease while
   * the ticket's current workspace rights are being resolved. */
  async ownsAttempt(row: MailDeliveryRow) {
    const check = this.check;
    if (!check || !row.lockedBy || !row.lockedUntil || !row.expiresAt)
      return false;
    const live = await this.db.mailDelivery.findUnique({
      where: {
        id: row.id,
        status: 'sending',
        mailName: 'RecordActivity',
        dedupeKey: row.dedupeKey,
        notificationId: row.notificationId,
        recipientUserId: row.recipientUserId,
        recipientEmail: row.recipientEmail,
        actorUserId: row.actorUserId,
        workspaceId: row.workspaceId,
        attemptCount: row.attemptCount,
        lockedBy: row.lockedBy,
        lockedUntil: row.lockedUntil,
        expiresAt: row.expiresAt,
      },
      select: { id: true },
    });
    return (
      !!live &&
      this.check === check &&
      row.lockedUntil.getTime() > Date.now() &&
      row.expiresAt.getTime() > Date.now()
    );
  }
  /** Forward only settled, persisted native outcomes, including cancellation
   * during the attempt. A retry or a lost worker lease isn't a receipt. */
  async settled(id: string, ticketId: string) {
    const receipt = this.receipt;
    if (!receipt || !recordId.safeParse(ticketId).success) return;
    const row = await this.db.mailDelivery.findUnique({
      where: {
        id,
        mailName: 'RecordActivity',
        notificationId: ticketId,
        dedupeKey: recordMailKey(ticketId),
      },
      select: { status: true, lastErrorCode: true },
    });
    if (!row || this.receipt !== receipt) return;
    const outcome = recordMailStatus(row.status, row.lastErrorCode);
    if (outcome) await receipt(ticketId, outcome);
  }
  async recipient(accountId: string, ticketId: string, expected?: string) {
    if (!accountId || !recordId.safeParse(ticketId).success) return null;
    const check = this.check;
    if (!check) throw new Error('Record delivery policy unavailable');
    const user = await this.db.user.findUnique({
      where: { id: accountId, disabled: false, registered: true },
      select: { email: true, emailVerifiedAt: true },
    });
    if (
      !user?.emailVerifiedAt ||
      !user.email ||
      (expected !== undefined && expected !== user.email)
    )
      return null;
    if (!(await check(accountId, ticketId, user.email)) || this.check !== check)
      return null;
    return user.email;
  }
}

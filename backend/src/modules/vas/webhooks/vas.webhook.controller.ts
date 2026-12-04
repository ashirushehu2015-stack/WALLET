import { Request, Response } from 'express';
import crypto from 'crypto';
import { WebhookStatus } from '@prisma/client';
import { prisma } from '../../../config/db';
import { logger } from '../../../config/logger';
import { VASTransactionService } from '../services/vas.transaction.service';

export class VASWebhookController {
  /**
   * Builds a lifecycle-safe unique event reference combining requestId and payloadHash.
   * Ensures exact duplicate webhook replays are ignored while distinct status-transition
   * callbacks (e.g., PENDING -> DELIVERED/FAILED) for the same requestId are NEVER dropped.
   */
  public static buildEventReference(requestId: string, payloadHash: string): string {
    return `${requestId}:${payloadHash.slice(0, 16)}`;
  }

  /**
   * POST /api/v1/webhooks/vtpass
   */
  static async handleVTPassCallback(req: Request, res: Response) {
    const payload = req.body;
    logger.info('Received VTpass webhook notification:', JSON.stringify(payload));

    const requestId = payload.request_id || payload.content?.transactions?.requestId || payload.data?.request_id;
    if (!requestId) {
      return res.status(200).json({ response: 'success', status: 'IGNORED', message: 'Missing request_id' });
    }

    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const eventReference = this.buildEventReference(String(requestId), payloadHash);

    // 1. Payload-scoped Webhook Deduplication (preserves PENDING -> DELIVERED/FAILED transitions)
    const existing = await prisma.vASWebhookEvent.findUnique({
      where: { eventReference },
    });

    if (existing && existing.processingStatus === WebhookStatus.PROCESSED) {
      logger.info(`VTpass webhook event [${eventReference}] already processed (exact replay).`);
      return res.status(200).json({ response: 'success', status: 'IGNORED', message: 'Duplicate event' });
    }

    await prisma.vASWebhookEvent.upsert({
      where: { eventReference },
      update: { payload, payloadHash },
      create: {
        providerName: 'VTPASS',
        eventReference,
        eventType: payload.type || payload.content?.transactions?.status || 'TRANSACTION_STATUS',
        payloadHash,
        payload,
        processingStatus: WebhookStatus.RECEIVED,
      },
    });

    try {
      // 2. Zero-trust Requery & reconcile transaction based on authoritative provider state
      await VASTransactionService.requeryTransaction(String(requestId));

      await prisma.vASWebhookEvent.update({
        where: { eventReference },
        data: {
          processingStatus: WebhookStatus.PROCESSED,
          processedAt: new Date(),
        },
      });

      return res.status(200).json({ response: 'success', status: 'SUCCESS' });
    } catch (err: any) {
      logger.error(`Error processing VTpass webhook [${eventReference}]:`, err.message);
      await prisma.vASWebhookEvent.update({
        where: { eventReference },
        data: {
          processingStatus: WebhookStatus.FAILED,
          errorMessage: err.message,
        },
      });
      return res.status(200).json({ response: 'success', status: 'ERROR', message: err.message });
    }
  }
}

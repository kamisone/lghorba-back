import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, In, Repository } from 'typeorm';
import { CommerceNotificationService } from '../commerce/notifications/commerce-notification.service';
import { DateTimeService } from '../date-time/date-time.service';
import { IngestedEmail } from './entities/ingested-email.entity';

export const EMAIL_FAILURE_NOTICE =
  'This booking is not in Vitecamion and the other platform is not blocked.';

export interface EmailFailureContext {
  /** Vitecamion car name, when the car was identified before the failure. */
  carName?: string | null;
  /** Reason to report when the email row has no errorMessage (unexpected throw). */
  fallbackReason?: string;
}

/** Masks phone numbers and email addresses an error message might carry, and caps its length. */
export function redactReason(reason: string): string {
  const masked = reason
    .replace(/[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/gi, '[email]')
    .replace(/\+?\d[\d\s().-]{7,}\d/g, '[phone]');
  return masked.length > 300 ? `${masked.slice(0, 297)}...` : masked;
}

const PROVIDER_LABEL: Record<string, string> = { turo: 'Turo', getaround: 'Getaround' };

/**
 * Sends one urgent admin alert when a booking email fails for good.
 *
 * "Once" is enforced in the database: the alert is claimed by setting
 * `failureAlertedAt` with a conditional UPDATE, so retries, duplicate worker
 * events or concurrent workers cannot send it twice. A replay clears the flag.
 *
 * Never throws: an alert problem must not affect email processing.
 * Guest name and phone are deliberately never included.
 */
@Injectable()
export class EmailFailureAlertService {
  private readonly logger = new Logger(EmailFailureAlertService.name);

  constructor(
    @InjectRepository(IngestedEmail)
    private readonly repo: Repository<IngestedEmail>,
    private readonly notifications: CommerceNotificationService,
    private readonly dateTime: DateTimeService,
  ) {}

  async alertFinalFailure(emailId: string, ctx: EmailFailureContext = {}): Promise<void> {
    try {
      const claim = await this.repo.update(
        { id: emailId, failureAlertedAt: IsNull(), status: Not(In(['booked', 'skipped'])) },
        { failureAlertedAt: new Date() },
      );
      if (!claim.affected) return; // already alerted, or the email did not fail

      const email = await this.repo.findOne({ where: { id: emailId } });
      if (!email) return;

      await this.notifications.notify(this.buildPayload(email, ctx));
      this.logger.warn(`Sent failed-email alert for email ${emailId}`);
    } catch (err) {
      this.logger.error(`Failed-email alert for email ${emailId} could not be sent: ${(err as Error).message}`);
    }
  }

  private buildPayload(email: IngestedEmail, ctx: EmailFailureContext) {
    const extracted = email.extractedBooking;
    const provider  = email.provider ?? extracted?.provider ?? null;
    const platform  = provider ? PROVIDER_LABEL[provider] ?? provider : 'Unknown platform';
    const reservation = email.reservationNumber ?? extracted?.reservationNumber ?? null;

    const car = ctx.carName
      ? ctx.carName
      : extracted?.vehicleName
        ? `Not identified (email says "${extracted.vehicleName}")`
        : 'Unknown';

    const dates = extracted?.startDateTime && extracted?.endDateTime
      ? `${this.fmt(extracted.startDateTime)} → ${this.fmt(extracted.endDateTime)}`
      : 'Unknown';

    const reason = redactReason(email.errorMessage ?? ctx.fallbackReason ?? 'Unknown error');

    return {
      event:     'email_import_failed' as const,
      urgent:    true,
      summary:   `Booking email failed: ${platform}${reservation ? ` #${reservation}` : ''}`,
      notice:    EMAIL_FAILURE_NOTICE,
      details: [
        { label: 'Platform',    value: platform },
        { label: 'Reservation', value: reservation ?? 'Unknown' },
        { label: 'Car',         value: car },
        { label: 'Dates',       value: dates },
        { label: 'Reason',      value: reason },
      ],
      detailUrl: `/admin/email-ingestion?id=${email.id}`,
    };
  }

  private fmt(iso: string): string {
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : this.dateTime.format(d);
  }
}

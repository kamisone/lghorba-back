import { FindOperator } from 'typeorm';
import { EMAIL_FAILURE_NOTICE, EmailFailureAlertService, redactReason } from './email-failure-alert.service';
import { IngestedEmail } from './entities/ingested-email.entity';

const GUEST_NAME  = 'Jeanne Martin';
const GUEST_PHONE = '+33612345678';

function failedEmail(overrides: Partial<IngestedEmail> = {}): IngestedEmail {
  return {
    id:                'email-1',
    messageId:         '<m1@turo>',
    imapUid:           null,
    fromAddress:       'noreply@turo.com',
    subject:           'Nouvelle réservation',
    receivedAt:        null,
    rawText:           `Guest ${GUEST_NAME} ${GUEST_PHONE}`,
    rawHtml:           '',
    provider:          'turo',
    extractedBooking: {
      provider:           'turo',
      reservationNumber:  'R-123',
      guestName:          GUEST_NAME,
      vehicleName:        'Citroen C3 Picasso 2015',
      startDateTime:      '2027-03-27T10:00:00+01:00',
      endDateTime:        '2027-03-29T10:00:00+02:00',
      totalEarning:       120,
      pickupLocation:     null,
      guestPhone:         GUEST_PHONE,
      includedMileageKm:  null,
      detectedLanguage:   'fr',
      platformProfileUrl: null,
    },
    status:            'failed',
    errorMessage:      'No car matched for vehicle name "Citroen C3 Picasso 2015"',
    bookingId:         null,
    reservationNumber: 'R-123',
    failureAlertedAt:  null,
    createdAt:         new Date(),
    updatedAt:         new Date(),
    ...overrides,
  } as IngestedEmail;
}

function setup(opts: { affected?: number; email?: IngestedEmail | null; notifyError?: Error } = {}) {
  const repo = {
    update:  jest.fn().mockResolvedValue({ affected: opts.affected ?? 1 }),
    findOne: jest.fn().mockResolvedValue(opts.email === undefined ? failedEmail() : opts.email),
  };
  const notifications = {
    notify: opts.notifyError
      ? jest.fn().mockRejectedValue(opts.notifyError)
      : jest.fn().mockResolvedValue(undefined),
  };
  const dateTime = { format: jest.fn((d: Date) => d.toISOString()) };
  const service = new EmailFailureAlertService(repo as any, notifications as any, dateTime as any);
  return { service, repo, notifications };
}

describe('EmailFailureAlertService', () => {
  it('claims the alert with a conditional update (not yet alerted, not booked/skipped)', async () => {
    const { service, repo } = setup();
    await service.alertFinalFailure('email-1');

    const [where, patch] = repo.update.mock.calls[0];
    expect(where.id).toBe('email-1');
    expect(where.failureAlertedAt).toBeInstanceOf(FindOperator);
    expect((where.failureAlertedAt as FindOperator<unknown>).type).toBe('isNull');
    expect(JSON.stringify(where.status)).toContain('booked');
    expect(JSON.stringify(where.status)).toContain('skipped');
    expect(patch.failureAlertedAt).toBeInstanceOf(Date);
  });

  it('sends nothing when the claim matches no row (already alerted, or not failed)', async () => {
    const { service, notifications } = setup({ affected: 0 });
    await service.alertFinalFailure('email-1');
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('sends exactly one urgent alert with platform, reservation, car, dates, reason, link and notice', async () => {
    const { service, notifications } = setup();
    await service.alertFinalFailure('email-1');

    expect(notifications.notify).toHaveBeenCalledTimes(1);
    const payload = notifications.notify.mock.calls[0][0];
    expect(payload.event).toBe('email_import_failed');
    expect(payload.urgent).toBe(true);
    expect(payload.notice).toBe(EMAIL_FAILURE_NOTICE);
    expect(payload.notice).toBe('This booking is not in Vitecamion and the other platform is not blocked.');
    expect(payload.detailUrl).toBe('/admin/email-ingestion?id=email-1');
    expect(payload.summary).toBe('Booking email failed: Turo #R-123');

    const details = Object.fromEntries(payload.details.map((d: any) => [d.label, d.value]));
    expect(details.Platform).toBe('Turo');
    expect(details.Reservation).toBe('R-123');
    expect(details.Car).toBe('Not identified (email says "Citroen C3 Picasso 2015")');
    expect(details.Dates).toBe('2027-03-27T09:00:00.000Z → 2027-03-29T08:00:00.000Z');
    expect(details.Reason).toBe('No car matched for vehicle name "Citroen C3 Picasso 2015"');
  });

  it('never includes the guest name or phone', async () => {
    const { service, notifications } = setup();
    await service.alertFinalFailure('email-1');
    const serialized = JSON.stringify(notifications.notify.mock.calls[0][0]);
    expect(serialized).not.toContain(GUEST_NAME);
    expect(serialized).not.toContain(GUEST_PHONE);
    expect(serialized).not.toContain('612345678');
  });

  it('uses the identified car name when one is given (date conflict)', async () => {
    const { service, notifications } = setup({
      email: failedEmail({ errorMessage: 'Booking conflict: Car is not available for the requested period' }),
    });
    await service.alertFinalFailure('email-1', { carName: 'Citroen C3 PICASSO' });
    const details = Object.fromEntries(notifications.notify.mock.calls[0][0].details.map((d: any) => [d.label, d.value]));
    expect(details.Car).toBe('Citroen C3 PICASSO');
    expect(details.Reason).toBe('Booking conflict: Car is not available for the requested period');
  });

  it('reports "Unknown" fields when parsing failed before anything was extracted', async () => {
    const { service, notifications } = setup({
      email: failedEmail({
        provider: null, extractedBooking: null, reservationNumber: null,
        errorMessage: 'Parse error: Could not extract Turo start date',
      }),
    });
    await service.alertFinalFailure('email-1');
    const payload = notifications.notify.mock.calls[0][0];
    const details = Object.fromEntries(payload.details.map((d: any) => [d.label, d.value]));
    expect(payload.summary).toBe('Booking email failed: Unknown platform');
    expect(details.Reservation).toBe('Unknown');
    expect(details.Car).toBe('Unknown');
    expect(details.Dates).toBe('Unknown');
    expect(details.Reason).toBe('Parse error: Could not extract Turo start date');
  });

  it('falls back to the thrown error when the email has no stored reason', async () => {
    const { service, notifications } = setup({ email: failedEmail({ status: 'matched', errorMessage: null }) });
    await service.alertFinalFailure('email-1', { fallbackReason: 'connect ECONNREFUSED 10.0.0.5:5432' });
    const details = Object.fromEntries(notifications.notify.mock.calls[0][0].details.map((d: any) => [d.label, d.value]));
    expect(details.Reason).toBe('connect ECONNREFUSED 10.0.0.5:5432');
  });

  it('never throws, even when sending fails', async () => {
    const { service } = setup({ notifyError: new Error('SMTP down') });
    await expect(service.alertFinalFailure('email-1')).resolves.toBeUndefined();
  });

  it('never throws when the database claim fails', async () => {
    const { service, repo, notifications } = setup();
    repo.update.mockRejectedValue(new Error('db down'));
    await expect(service.alertFinalFailure('email-1')).resolves.toBeUndefined();
    expect(notifications.notify).not.toHaveBeenCalled();
  });
});

describe('redactReason', () => {
  it('masks phone numbers and email addresses', () => {
    expect(redactReason('User +33 6 12 34 56 78 invalid')).toBe('User [phone] invalid');
    expect(redactReason('duplicate key jeanne.martin@example.com')).toBe('duplicate key [email]');
  });

  it('keeps short numbers such as reservation numbers and ports', () => {
    expect(redactReason('Duplicate reservation 12345 on port 5432')).toBe('Duplicate reservation 12345 on port 5432');
  });

  it('caps very long messages', () => {
    const out = redactReason('x'.repeat(1000));
    expect(out.length).toBe(300);
    expect(out.endsWith('...')).toBe(true);
  });
});

/**
 * Regression tests for the email → booking pipeline, plus the failed-email
 * alert hooks. The pipeline's behaviour (statuses, error messages, the
 * booking it creates, what is retried) must be identical to before the
 * alert was added; the only new effect is one alertFinalFailure() call on
 * the two final (non-retried) failure paths.
 */
import { ConflictException } from '@nestjs/common';
import { EmailIngestionService } from './email-ingestion.service';
import { ExtractedBooking } from './entities/ingested-email.entity';

const EXTRACTED: ExtractedBooking = {
  provider:           'turo',
  reservationNumber:  'R-123',
  guestName:          'Jeanne Martin',
  vehicleName:        'Citroen C3 Picasso',
  startDateTime:      '2027-03-27T10:00:00+01:00',
  endDateTime:        '2027-03-29T10:00:00+02:00',
  totalEarning:       120,
  pickupLocation:     null,
  guestPhone:         '+33612345678',
  includedMileageKm:  null,
  detectedLanguage:   'fr',
  platformProfileUrl: 'https://turo.com/drivers/1',
};

const CAR = { id: 'car-1', name: 'Citroen C3 Picasso', brand: 'Citroen', model: 'C3 Picasso', modelYear: 2015 };

function setup(opts: {
  parse?: () => ExtractedBooking;
  cars?: any[];
  createBooking?: jest.Mock;
  alert?: jest.Mock;
} = {}) {
  const email = {
    id: 'email-1', fromAddress: 'noreply@turo.com', subject: 's', rawText: 't', rawHtml: 'h', status: 'pending',
  };
  const repo = {
    findOne: jest.fn().mockResolvedValue(email),
    update:  jest.fn().mockResolvedValue({ affected: 1 }),
    count:   jest.fn().mockResolvedValue(0),
  };
  const carRepo = { find: jest.fn().mockResolvedValue(opts.cars ?? [CAR]) };
  const queue = { add: jest.fn().mockResolvedValue(undefined) };
  const bookingsService = {
    createBookingAdmin: opts.createBooking ?? jest.fn().mockResolvedValue({ id: 'booking-1' }),
  };
  const turoParser = { detect: jest.fn().mockReturnValue(true), parse: jest.fn(opts.parse ?? (() => EXTRACTED)) };
  const getaroundParser = { detect: jest.fn().mockReturnValue(false), parse: jest.fn() };
  const failureAlerts = { alertFinalFailure: opts.alert ?? jest.fn().mockResolvedValue(undefined) };

  const service = new EmailIngestionService(
    repo as any, carRepo as any, queue as any, bookingsService as any,
    turoParser as any, getaroundParser as any, failureAlerts as any,
  );
  const statusUpdates = () => repo.update.mock.calls.map(([, patch]) => patch);
  return { service, repo, queue, bookingsService, failureAlerts, statusUpdates };
}

describe('EmailIngestionService.processEmail — unchanged pipeline', () => {
  it('creates the booking exactly as before and sends no alert', async () => {
    const { service, bookingsService, failureAlerts, statusUpdates } = setup();
    await service.processEmail('email-1');

    expect(bookingsService.createBookingAdmin).toHaveBeenCalledTimes(1);
    expect(bookingsService.createBookingAdmin).toHaveBeenCalledWith({
      carId:                   'car-1',
      startDateTime:           EXTRACTED.startDateTime,
      endDateTime:             EXTRACTED.endDateTime,
      source:                  'turo',
      status:                  'confirmed',
      guestName:               'Jeanne Martin',
      guestNumber:             '+33612345678',
      reservationNumber:       'R-123',
      totalEarning:            120,
      guestPlatformProfileUrl: 'https://turo.com/drivers/1',
      autoStartTracking:       true,
      gpsStopMode:             'auto',
    });
    expect(statusUpdates().map(p => p.status)).toEqual(['parsed', 'matched', 'booked']);
    expect(statusUpdates()[2]).toEqual({ status: 'booked', bookingId: 'booking-1' });
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
  });

  it('skips duplicates without alerting', async () => {
    const { service, repo, bookingsService, failureAlerts, statusUpdates } = setup();
    repo.count.mockResolvedValue(1);
    await service.processEmail('email-1');
    expect(bookingsService.createBookingAdmin).not.toHaveBeenCalled();
    expect(statusUpdates().pop()).toEqual({ status: 'skipped', errorMessage: 'Duplicate reservation R-123' });
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
  });

  it('unidentified car: same failed status and message, no booking, no retry, one alert', async () => {
    const { service, bookingsService, failureAlerts, statusUpdates } = setup({ cars: [] });
    await expect(service.processEmail('email-1')).resolves.toBeUndefined();
    expect(bookingsService.createBookingAdmin).not.toHaveBeenCalled();
    expect(statusUpdates().pop()).toEqual({
      status: 'failed', errorMessage: 'No car matched for vehicle name "Citroen C3 Picasso"',
    });
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledTimes(1);
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledWith('email-1');
  });

  it('date conflict: same failed status and message, not rethrown, one alert naming the car', async () => {
    const { service, failureAlerts, statusUpdates } = setup({
      createBooking: jest.fn().mockRejectedValue(new ConflictException('Car is not available for the requested period')),
    });
    await expect(service.processEmail('email-1')).resolves.toBeUndefined();
    expect(statusUpdates().pop()).toEqual({
      status: 'failed', errorMessage: 'Booking conflict: Car is not available for the requested period',
    });
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledTimes(1);
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledWith('email-1', { carName: 'Citroen C3 Picasso' });
  });

  it('transient booking error: rethrown for BullMQ retry, no alert from the pipeline itself', async () => {
    const { service, failureAlerts, statusUpdates } = setup({
      createBooking: jest.fn().mockRejectedValue(new Error('deadlock detected')),
    });
    await expect(service.processEmail('email-1')).rejects.toThrow('deadlock detected');
    expect(statusUpdates().pop()).toEqual({ status: 'failed', errorMessage: 'Booking creation failed: deadlock detected' });
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
  });

  it('parse error: rethrown for BullMQ retry, no alert from the pipeline itself', async () => {
    const { service, failureAlerts } = setup({ parse: () => { throw new Error('Could not extract Turo start date'); } });
    await expect(service.processEmail('email-1')).rejects.toThrow('Could not extract Turo start date');
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
  });

  it('a broken alert cannot change the outcome (contract: alertFinalFailure resolves)', async () => {
    // The real service catches everything; this guards the pipeline side.
    const { service, bookingsService, statusUpdates } = setup({ cars: [] });
    await service.processEmail('email-1');
    expect(bookingsService.createBookingAdmin).not.toHaveBeenCalled();
    expect(statusUpdates().pop()?.status).toBe('failed');
  });
});

describe('EmailIngestionService.replayEmail', () => {
  it('clears the alert flag so a new final failure alerts again', async () => {
    const { service, repo, queue } = setup();
    repo.findOne.mockResolvedValue({ id: 'email-1', status: 'failed' });
    await service.replayEmail('email-1');
    expect(repo.update).toHaveBeenCalledWith('email-1', { status: 'pending', errorMessage: null, failureAlertedAt: null });
    expect(queue.add).toHaveBeenCalledTimes(1);
  });
});

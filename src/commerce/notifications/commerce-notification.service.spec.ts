import { CommerceNotificationService } from './commerce-notification.service';
import { COMMERCE_NOTIF_KEYS } from './commerce-notification.constants';

function setup(settings: Record<string, string>) {
  delete process.env.SMTP_HOST; // no mailer: email attempts are logged as skipped
  const settingsRepo = {
    find: jest.fn().mockResolvedValue(Object.entries(settings).map(([key, value]) => ({ key, value }))),
  };
  const logRepo = { create: jest.fn(x => x), save: jest.fn().mockResolvedValue(undefined) };
  const smsService = { addMessage: jest.fn().mockResolvedValue(undefined) };
  const service = new CommerceNotificationService(settingsRepo as any, logRepo as any, smsService as any);
  return { service, smsService, logRepo };
}

const SMS_ON_SHOP_EVENTS_ONLY = {
  [COMMERCE_NOTIF_KEYS.smsEnabled]: 'true',
  [COMMERCE_NOTIF_KEYS.smsPhones]:  JSON.stringify(['+33600000000']),
  [COMMERCE_NOTIF_KEYS.events]:     JSON.stringify(['payment_succeeded']),
};

describe('CommerceNotificationService.notify', () => {
  it('still drops non-urgent events that are not opted in (unchanged behaviour)', async () => {
    const { service, smsService } = setup(SMS_ON_SHOP_EVENTS_ONLY);
    await service.notify({ event: 'order_shipped', summary: 'Shipped' });
    expect(smsService.addMessage).not.toHaveBeenCalled();
  });

  it('sends urgent alerts on enabled channels even when the event is not opted in', async () => {
    const { service, smsService } = setup(SMS_ON_SHOP_EVENTS_ONLY);
    await service.notify({
      event:     'email_import_failed',
      urgent:    true,
      summary:   'Booking email failed: Turo #R-1',
      notice:    'This booking is not in Vitecamion and the other platform is not blocked.',
      details:   [{ label: 'Car', value: 'Citroen C3 PICASSO' }],
      detailUrl: '/admin/email-ingestion?id=e1',
    });
    expect(smsService.addMessage).toHaveBeenCalledTimes(1);
    const [, message] = smsService.addMessage.mock.calls[0];
    expect(message).toContain('URGENT: Booking email failed: Turo #R-1');
    expect(message).toContain('Car: Citroen C3 PICASSO');
    expect(message).toContain('This booking is not in Vitecamion and the other platform is not blocked.');
    expect(message).toContain('/admin/email-ingestion?id=e1');
  });

  it('urgent alerts still respect disabled channels', async () => {
    const { service, smsService } = setup({ [COMMERCE_NOTIF_KEYS.smsEnabled]: 'false' });
    await service.notify({ event: 'email_import_failed', urgent: true, summary: 'x' });
    expect(smsService.addMessage).not.toHaveBeenCalled();
  });
});

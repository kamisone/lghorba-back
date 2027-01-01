import { EmailIngestionProcessor } from './email-ingestion.processor';

function setup() {
  const dlqService = { route: jest.fn().mockResolvedValue(undefined) };
  const ingestionService = { processEmail: jest.fn() };
  const failureAlerts = { alertFinalFailure: jest.fn().mockResolvedValue(undefined) };
  const processor = new EmailIngestionProcessor(dlqService as any, ingestionService as any, failureAlerts as any);
  const job = (attemptsMade: number) => ({
    name: 'process-email', data: { ingestedEmailId: 'email-1' }, opts: { attempts: 3 }, attemptsMade,
  }) as any;
  return { processor, dlqService, failureAlerts, job };
}

describe('EmailIngestionProcessor — failed-email alert', () => {
  it('does not alert on intermediate failed attempts', async () => {
    const { processor, failureAlerts, dlqService, job } = setup();
    await processor.onFailed(job(1), new Error('timeout'));
    await processor.onFailed(job(2), new Error('timeout'));
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
    expect(dlqService.route).not.toHaveBeenCalled();
  });

  it('alerts once when retries are exhausted, after DLQ routing', async () => {
    const { processor, failureAlerts, dlqService, job } = setup();
    await processor.onFailed(job(3), new Error('timeout'));
    expect(dlqService.route).toHaveBeenCalledTimes(1);
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledTimes(1);
    expect(failureAlerts.alertFinalFailure).toHaveBeenCalledWith('email-1', { fallbackReason: 'timeout' });
  });

  it('ignores other job names', async () => {
    const { processor, failureAlerts } = setup();
    await processor.onFailed({ name: 'other', data: {}, opts: { attempts: 1 }, attemptsMade: 1 } as any, new Error('x'));
    expect(failureAlerts.alertFinalFailure).not.toHaveBeenCalled();
  });
});

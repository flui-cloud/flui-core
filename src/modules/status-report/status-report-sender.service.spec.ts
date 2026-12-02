jest.mock('@kubernetes/client-node', () => ({}));
jest.mock('../../common/net/egress-guard', () => ({
  guardedRequest: jest.fn(),
}));

import { guardedRequest } from '../../common/net/egress-guard';
import { StatusReportSenderService } from './status-report-sender.service';

describe('sending the status report to a pilot centre', () => {
  const build = () => {
    let row: any = null;
    const destinations = {
      findOne: jest.fn(async () => row),
      create: (r: any) => r,
      save: jest.fn(async (r: any) => {
        row = r;
        return r;
      }),
      delete: jest.fn(async () => {
        row = null;
      }),
    };
    const audit = { record: jest.fn(async () => undefined) };
    const service = new StatusReportSenderService(
      destinations as never,
      {
        encrypt: (v: string) => `enc:${v}`,
        decrypt: (v: string) => v.slice(4),
      } as never,
      { report: async () => ({ format: 'flui.status/v1' }) } as never,
      audit as never,
    );
    return { service, audit, row: () => row };
  };

  beforeEach(() => (guardedRequest as jest.Mock).mockReset());

  it('is off until the owner turns it on, and only over https with a real token', async () => {
    const { service } = build();
    expect((await service.view()).sending).toBe(false);
    await expect(
      service.turnOn('http://centre.example/in', 'x'.repeat(20), 'o@x'),
    ).rejects.toThrow('https');
    await expect(
      service.turnOn('https://centre.example/in', 'short', 'o@x'),
    ).rejects.toThrow('16');
  });

  it('sends the report with the token, keeps the token sealed, and writes it to the audit log', async () => {
    const { service, audit, row } = build();
    (guardedRequest as jest.Mock).mockResolvedValue({ status: 202 });
    const view = await service.turnOn(
      'https://centre.example/in',
      'centre-token-0123456789',
      'owner@x',
    );
    expect(row().encryptedToken).toBe('enc:centre-token-0123456789');
    const call = (guardedRequest as jest.Mock).mock.calls[0][0];
    expect(call).toMatchObject({
      url: 'https://centre.example/in',
      method: 'POST',
      data: { format: 'flui.status/v1' },
      headers: { authorization: 'Bearer centre-token-0123456789' },
    });
    expect(view).toMatchObject({
      sending: true,
      lastOutcome: 'sent',
      turnedOnBy: 'owner@x',
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'status report sent',
        outcome: 'ok',
        target: { destination: 'centre.example' },
      }),
    );
  });

  it('records a send that did not arrive, and stops when turned off', async () => {
    const { service, audit } = build();
    (guardedRequest as jest.Mock).mockRejectedValue(
      new Error('connect ECONNREFUSED'),
    );
    const view = await service.turnOn(
      'https://centre.example/in',
      'centre-token-0123456789',
      null,
    );
    expect(view.lastOutcome).toContain('not delivered');
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed' }),
    );
    await service.turnOff();
    (guardedRequest as jest.Mock).mockClear();
    await service.send();
    expect(guardedRequest).not.toHaveBeenCalled();
  });
});

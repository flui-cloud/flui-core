import { toCrashDiagnosisDto } from './crash-diagnosis.mapper';

describe('toCrashDiagnosisDto', () => {
  it('leaves the pod snapshot the diagnosis was made from in the row', () => {
    const dto = toCrashDiagnosisDto({
      id: 'd1',
      applicationId: 'a1',
      podName: 'web-1',
      containerName: 'web',
      title: 'Out of memory',
      podSnapshot: {
        spec: { nodeName: 'worker-1', containers: [{ env: [{ value: 'x' }] }] },
        status: { hostIP: '10.0.0.4' },
      },
    } as never);

    expect(dto).not.toHaveProperty('podSnapshot');
    expect(JSON.stringify(dto)).not.toContain('worker-1');
    expect(dto).toMatchObject({ id: 'd1', title: 'Out of memory' });
  });
});

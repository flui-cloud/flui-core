import { operationStepLine } from './operation-step-line';

describe('the step an operation is on', () => {
  const metadata = {
    operationSteps: [
      { description: 'Validating' },
      { description: 'Creating the server' },
      { description: 'Finalizing' },
    ],
  };

  it('names the step and the total', () => {
    expect(
      operationStepLine({ currentStepIndex: 1, totalSteps: 3, metadata }),
    ).toBe('Step 2 of 3 · Creating the server');
  });

  it('stays within the total when the index runs past it', () => {
    expect(
      operationStepLine({ currentStepIndex: 3, totalSteps: 3, metadata }),
    ).toBe('Step 3 of 3 · Finalizing');
  });

  it('counts without names, and says nothing without a total', () => {
    expect(operationStepLine({ currentStepIndex: 0, totalSteps: 5 })).toBe(
      'Step 1 of 5',
    );
    expect(operationStepLine({ currentStepIndex: 0, totalSteps: 0 })).toBe('');
  });
});

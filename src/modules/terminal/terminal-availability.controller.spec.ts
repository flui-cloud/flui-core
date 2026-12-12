import { TerminalAvailabilityController } from './terminal-availability.controller';
import { TerminalFeatureConfig } from './terminal-feature.config';

describe('whether a shell opens from the browser', () => {
  const previous = process.env.FLUI_WEB_TERMINAL_ENABLED;
  afterEach(() => {
    if (previous === undefined) delete process.env.FLUI_WEB_TERMINAL_ENABLED;
    else process.env.FLUI_WEB_TERMINAL_ENABLED = previous;
  });

  const answer = () =>
    new TerminalAvailabilityController(
      new TerminalFeatureConfig(),
    ).availability();

  it('is no unless the operator turned it on', () => {
    delete process.env.FLUI_WEB_TERMINAL_ENABLED;
    expect(answer()).toEqual({ browserTerminal: false });
    process.env.FLUI_WEB_TERMINAL_ENABLED = 'yes';
    expect(answer()).toEqual({ browserTerminal: false });
  });

  it('is yes once it is', () => {
    process.env.FLUI_WEB_TERMINAL_ENABLED = 'true';
    expect(answer()).toEqual({ browserTerminal: true });
  });
});

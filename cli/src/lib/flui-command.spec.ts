import { fluiCommand, profiled } from './flui-command';
import { ProfileManager } from './profile-manager';

describe('fluiCommand', () => {
  afterEach(() => jest.restoreAllMocks());

  it('names no profile when this computer has only one', () => {
    jest.spyOn(ProfileManager, 'listProfiles').mockReturnValue(['default']);
    expect(fluiCommand('auth login')).toBe('flui auth login');
  });

  it('names the profile the command must run against when there are several', () => {
    jest
      .spyOn(ProfileManager, 'listProfiles')
      .mockReturnValue(['default', 'rebuilt']);
    jest.spyOn(ProfileManager, 'getActiveProfile').mockReturnValue('default');
    expect(fluiCommand('auth login', 'rebuilt')).toBe(
      'flui --profile rebuilt auth login',
    );
    expect(fluiCommand('env status')).toBe('flui --profile default env status');
  });

  it('names the profile for every flui of a shown line', () => {
    jest.spyOn(ProfileManager, 'listProfiles').mockReturnValue(['a', 'b']);
    expect(
      profiled(
        'FLUI_KEY=$(flui backup platform restore --print-key) flui env create && flui --profile a env status',
        'b',
      ),
    ).toBe(
      'FLUI_KEY=$(flui --profile b backup platform restore --print-key) flui --profile b env create && flui --profile a env status',
    );
    jest.spyOn(ProfileManager, 'listProfiles').mockReturnValue(['a']);
    expect(profiled('flui env create', 'a')).toBe('flui env create');
  });
});

import {
  VIBE_BLOCK,
  hasVibeServer,
  removeVibeServer,
  setVibeServer,
} from './vibe-config';

const OTHER =
  '[[mcp_servers]]\nname = "docs"\ntransport = "http"\nurl = "https://docs"\n';

describe('the Mistral Vibe settings of a repository', () => {
  it('are made with the flui server alone when there are none', () => {
    expect(setVibeServer(null)).toBe(VIBE_BLOCK);
    expect(removeVibeServer(VIBE_BLOCK)).toBe('');
  });

  it('keep everything else, and the same link twice changes nothing', () => {
    const before = `active_model = "devstral"\nskills = [\n  "a",\n]\n\n${OTHER}\n[mcp_servers.env]\nTOKEN = "x"\n\n[tools.bash]\npermission = "ask"\n`;
    const once = setVibeServer(before);
    expect(once).toBe(`${before}\n${VIBE_BLOCK}`);
    expect(setVibeServer(once)).toBe(once);
    expect(removeVibeServer(once)).toBe(before);
  });

  it('replace an older flui server together with its own sub-tables', () => {
    const old = `[[mcp_servers]]\nname = 'flui' # old\ntransport = "stdio"\ncommand = "npx"\n[mcp_servers.env]\nA = "1"\n\n${OTHER}`;
    expect(hasVibeServer(old)).toBe(true);
    expect(removeVibeServer(old)).toBe(OTHER);
    expect(setVibeServer(old)).toBe(`${OTHER}\n${VIBE_BLOCK}`);
  });

  it('leave a list written on one line to the person', () => {
    expect(() => setVibeServer('mcp_servers = []\n')).toThrow(/by hand/);
  });
});

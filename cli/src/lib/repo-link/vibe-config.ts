const TABLE = /^\s*\[\[\s*mcp_servers\s*\]\]\s*(#.*)?$/;
const HEADER = /^\s*\[/;
const NAMED_FLUI = /^\s*name\s*=\s*(["'])flui\1\s*(#.*)?$/;
const INLINE = /^\s*mcp_servers\s*=/;

export const VIBE_BLOCK =
  '[[mcp_servers]]\nname = "flui"\ntransport = "stdio"\ncommand = "flui"\nargs = ["mcp"]\n';

interface Part {
  lines: string[];
  server: boolean;
}

/** The file cut at its table headers, so one server can be taken out whole. */
function partsOf(content: string): Part[] {
  const parts: Part[] = [{ lines: [], server: false }];
  let depth = 0;
  for (const line of content.split('\n')) {
    if (depth === 0 && HEADER.test(line)) {
      parts.push({ lines: [], server: TABLE.test(line) });
    }
    parts.at(-1)!.lines.push(line);
    // A list over several lines may hold lines that begin like a header.
    if (!HEADER.test(line) || depth > 0) {
      const bare = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'|#.*$/g, '');
      for (const char of bare) {
        if (char === '[') depth += 1;
        else if (char === ']') depth = Math.max(0, depth - 1);
      }
    }
  }
  return parts;
}

const isFlui = (part: Part) =>
  part.server && part.lines.some((line) => NAMED_FLUI.test(line));

export function hasVibeServer(content: string): boolean {
  return partsOf(content).some(isFlui);
}

export function removeVibeServer(content: string): string {
  const parts = partsOf(content);
  const kept: Part[] = [];
  parts.forEach((part, i) => {
    // The sub-tables of a server, such as its env, belong to the one above.
    const owner = parts
      .slice(0, i + 1)
      .reverse()
      .find((p) => !/^\s*\[\s*mcp_servers\s*\./.test(p.lines[0] ?? ''));
    if (!owner || !isFlui(owner)) kept.push(part);
  });
  const text = kept
    .flatMap((p) => p.lines)
    .join('\n')
    .trimEnd();
  return text ? `${text}\n` : '';
}

export function setVibeServer(content: string | null): string {
  const kept = removeVibeServer(content ?? '');
  if (partsOf(kept)[0].lines.some((line) => INLINE.test(line))) {
    throw new Error(
      'lists its servers as mcp_servers = [...]; add the flui server by hand',
    );
  }
  return kept ? `${kept}\n${VIBE_BLOCK}` : VIBE_BLOCK;
}

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const KEV_URL =
  process.env.KEV_URL ??
  'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json';
const HIGH_BLOCK_FROM = process.env.HIGH_BLOCK_FROM ?? '';

function readAudit() {
  if (process.env.AUDIT_JSON) {
    return JSON.parse(readFileSync(process.env.AUDIT_JSON, 'utf8'));
  }
  try {
    return JSON.parse(
      execFileSync('pnpm', ['audit', '--prod', '--json'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch (error) {
    if (error.stdout) return JSON.parse(error.stdout);
    throw error;
  }
}

async function readKev() {
  if (process.env.KEV_JSON) {
    return JSON.parse(readFileSync(process.env.KEV_JSON, 'utf8'));
  }
  const response = await fetch(KEV_URL);
  if (!response.ok) {
    throw new Error(`Known exploited vulnerabilities list: HTTP ${response.status}`);
  }
  return response.json();
}

export function evaluate(audit, kev, today, highBlockFrom) {
  const exploited = new Set(kev.vulnerabilities.map((v) => v.cveID));
  const findings = Object.values(audit.advisories ?? {}).map((a) => ({
    module: a.module_name,
    severity: a.severity,
    id: a.github_advisory_id ?? String(a.id),
    cves: a.cves ?? [],
    patched: a.patched_versions,
    path: a.findings?.[0]?.paths?.[0] ?? a.module_name,
  }));
  const highsBlock = Boolean(highBlockFrom) && today >= highBlockFrom;
  const blocking = [];
  const warnings = [];
  for (const f of findings) {
    const known = f.cves.filter((c) => exploited.has(c));
    if (known.length) blocking.push({ ...f, reason: `known exploited (${known.join(', ')})` });
    else if (f.severity === 'critical') blocking.push({ ...f, reason: 'critical' });
    else if (f.severity === 'high') (highsBlock ? blocking : warnings).push({ ...f, reason: 'high' });
  }
  return { blocking, warnings, highsBlock };
}

function line(f) {
  return `${f.module} ${f.id} (${f.reason}) fixed in ${f.patched} via ${f.path}`;
}

async function main() {
  const [audit, kev] = await Promise.all([readAudit(), readKev()]);
  const today = new Date().toISOString().slice(0, 10);
  const { blocking, warnings, highsBlock } = evaluate(audit, kev, today, HIGH_BLOCK_FROM);
  for (const f of warnings) console.log(`::warning title=Dependency vulnerability::${line(f)}`);
  for (const f of blocking) console.log(`::error title=Dependency vulnerability::${line(f)}`);
  if (warnings.length && HIGH_BLOCK_FROM && !highsBlock) {
    console.log(`High findings block from ${HIGH_BLOCK_FROM}: ${warnings.length} open.`);
  }
  console.log(`${blocking.length} blocking, ${warnings.length} warnings.`);
  if (blocking.length) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(2);
  });
}

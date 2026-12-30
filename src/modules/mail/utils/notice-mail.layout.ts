export interface NoticeTone {
  label: string;
  color: string;
  tint: string;
}

export const NOTICE_TONES: Record<string, NoticeTone> = {
  critical: { label: 'Critical', color: '#b42318', tint: '#fef3f2' },
  warning: { label: 'Warning', color: '#b54708', tint: '#fffaeb' },
  info: { label: 'Info', color: '#175cd3', tint: '#eff8ff' },
  resolved: { label: 'Recovered', color: '#067647', tint: '#ecfdf3' },
};

/** What every notice mail of an installation shows, in the same card. */
export interface NoticeMail {
  tone: NoticeTone;
  installation: string | null;
  logoUrl: string | null;
  headline: string;
  description: string;
  rows: [string, string][];
  /** A command or a value to copy, under its label. */
  block: { label: string; value: string } | null;
  button: { label: string; link: string } | null;
  /** The button above the block when the dashboard is the first way to act. */
  buttonFirst?: boolean;
  closing: string | null;
  why: string;
  /** Where the reader turns emails like this one off. */
  choose?: string | null;
}

export const TURN_OFF_EMAILS = 'Turn off emails like this';

/**
 * The installation as a reader recognises it: the dashboard's host, without
 * the `app.` every installer puts in front of its own domain.
 */
export function installationLabel(dashboardUrl?: string | null): string | null {
  if (!dashboardUrl) return null;
  try {
    return new URL(dashboardUrl).host.replace(/^app\./, '');
  } catch {
    return null;
  }
}

/**
 * Mail clients drop inline SVG and data URIs, so the mark is the PNG the
 * installation's own dashboard already serves.
 */
const DASHBOARD_LOGO_PATH = '/icons/logo.png';

export function dashboardAsset(
  path: string,
  dashboardUrl?: string | null,
): string | null {
  if (!dashboardUrl) return null;
  try {
    return new URL(path, dashboardUrl).toString();
  } catch {
    return null;
  }
}

export function dashboardLogo(dashboardUrl?: string | null): string | null {
  return dashboardAsset(DASHBOARD_LOGO_PATH, dashboardUrl);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatUtc(date: Date): string {
  const formatted = date.toLocaleString('en-GB', {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `${formatted} UTC`;
}

const FONT =
  "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = 'SFMono-Regular,Menlo,Consolas,monospace';

function cell(style: string, inner: string): string {
  return `<tr><td style="${style}">${inner}</td></tr>`;
}

export function noticeMailHtml(c: NoticeMail): string {
  const e = escapeHtml;
  const name = c.installation ? `Flui · ${e(c.installation)}` : 'Flui';
  const logo = c.logoUrl
    ? `<img src="${e(c.logoUrl)}" width="24" height="24" alt="Flui" style="display:inline-block;width:24px;height:24px;border:0;vertical-align:middle;margin-right:8px">`
    : '';
  const brand = `${logo}<span style="vertical-align:middle">${name}</span>`;
  const rows = c.rows
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 16px 6px 0;color:#667085;white-space:nowrap;vertical-align:top">${e(k)}</td>` +
        `<td style="padding:6px 0;color:#101828;word-break:break-word">${e(v)}</td></tr>`,
    )
    .join('');
  const badge = `<span style="display:inline-block;padding:2px 10px;border-radius:999px;background:${c.tone.tint};color:${c.tone.color};font-weight:600;font-size:12px">${e(c.tone.label)}</span>`;
  const block = c.block
    ? `<div style="font-weight:600;margin-bottom:6px">${e(c.block.label)}</div><div style="font-family:${MONO};font-size:12px;background:#f9fafb;border:1px solid #eaecf0;border-radius:8px;padding:10px 12px;word-break:break-all;white-space:pre-line">${e(c.block.value)}</div>`
    : null;
  const button = c.button
    ? `<a href="${e(c.button.link)}" style="display:inline-block;background:#101828;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:8px">${e(c.button.label)}</a>`
    : null;

  const blockCell = block ? cell('padding:16px 24px 0 24px', block) : '';
  const buttonCell = button ? cell('padding:20px 24px 4px 24px', button) : '';

  const choose = c.choose
    ? `<br><a href="${e(c.choose)}" style="color:#667085;text-decoration:underline">${TURN_OFF_EMAILS}</a>`
    : '';

  const body = [
    cell('padding:20px 24px 0 24px;color:#667085;font-size:13px', brand),
    cell('padding:12px 24px 0 24px', badge),
    cell(
      'padding:10px 24px 0 24px;font-size:18px;font-weight:600;line-height:1.35',
      e(c.headline),
    ),
    c.description
      ? cell(
          'padding:8px 24px 0 24px;color:#344054;white-space:pre-line',
          e(c.description),
        )
      : '',
    cell(
      'padding:16px 24px 0 24px',
      `<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-top:1px solid #eaecf0;font-size:13px">${rows}</table>`,
    ),
    ...(c.buttonFirst ? [buttonCell, blockCell] : [blockCell, buttonCell]),
    c.closing
      ? cell('padding:16px 24px 4px 24px;color:#475467', e(c.closing))
      : '',
    cell(
      'padding:16px 24px 20px 24px;color:#98a2b3;font-size:12px;border-top:1px solid #eaecf0',
      `${e(c.why)}${choose}`,
    ),
  ].join('\n');

  const card = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #eaecf0;border-radius:12px;font-family:${FONT};font-size:14px;line-height:1.5;color:#101828">\n${body}\n</table>`;

  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f2f4f7">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f2f4f7;padding:24px 12px">
<tr><td align="center">
${card}
</td></tr>
</table>
</body></html>`;
}

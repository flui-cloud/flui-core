export const devicePagePolicy = (nonce: string): string =>
  [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');

const escaped = (text: string): string =>
  text.replaceAll(
    /[&<>"']/g,
    (character) => `&#${character.codePointAt(0) ?? 0};`,
  );

/** One page, no other file: the sign-in address serves nothing else of Flui's. */
export const deviceSetupPage = (
  nonce: string,
  device: string,
): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Add this device</title>
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<style nonce="${nonce}">
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100dvh; display: grid; place-items: center; padding: 16px;
    background: #f4f5f8; color: #151922; font: 16px/1.5 'IBM Plex Sans', system-ui, sans-serif; }
  main { width: 100%; max-width: 380px; padding: 32px 24px; text-align: center;
    background: #fff; border: 1px solid #dcdfe6; border-radius: 12px; }
  .mark { display: grid; place-items: center; width: 72px; height: 72px; margin: 0 auto 20px;
    border-radius: 50%; background: #e9eefc; color: #2350c8; }
  .mark svg { width: 36px; height: 36px; fill: none; stroke: currentColor; stroke-width: 1.8;
    stroke-linecap: round; stroke-linejoin: round; }
  [data-state='done'] .mark { background: #e2f1e7; color: #1c7440; }
  [data-state='failed'] .mark { background: #fdeceb; color: #b3261e; }
  h1 { margin: 0 0 20px; font-size: 20px; line-height: 1.3; }
  input, button, a { display: block; width: 100%; min-height: 48px; border-radius: 8px; font: inherit; }
  input { padding: 0 14px; border: 1px solid #8a92a6; background: #fff; color: inherit; }
  button, a { margin-top: 12px; border: 0; background: #2350c8; color: #fff; font-weight: 600;
    line-height: 48px; text-decoration: none; cursor: pointer; }
  button:disabled { opacity: .6; }
  p { margin: 0 0 20px; color: #5b6472; font-size: 14px; }
  [hidden] { display: none; }
</style>
</head>
<body>
<main data-state="ready">
  <div class="mark" aria-hidden="true">
    <svg viewBox="0 0 24 24"><path id="icon" d="M12 10a2 2 0 0 0-2 2c0 1.02-.1 2.51-.26 4M14 13.12c0 2.38 0 6.38-1 8.88M17.29 21.02c.12-.6.43-2.3.5-3.02M2 12a10 10 0 0 1 18-6M2 16h.01M21.8 16c.2-2 .131-5.354 0-6M5 19.5C5.5 18 6 15 6 12a6 6 0 0 1 .34-2M8.65 22c.21-.66.45-1.32.57-2M9 6.8a6 6 0 0 1 9 5.2v2"/></svg>
  </div>
  <h1 id="title" role="status">Add this device</h1>
  <p id="why" hidden></p>
  <input id="name" aria-label="Name of this device" maxlength="100" value="${escaped(device)}">
  <button id="add" type="button">Continue</button>
  <a id="back" hidden>Back to Flui</a>
</main>
<script nonce="${nonce}">
  const $ = (id) => document.getElementById(id);
  const ticket = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const bytes = (text) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const text = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const ICONS = { done: 'M20 6 9 17l-5-5', failed: 'M18 6 6 18M6 6l12 12' };
  let options = null;

  function show(state, title, why) {
    document.querySelector('main').dataset.state = state;
    $('icon').setAttribute('d', ICONS[state]);
    $('title').textContent = title;
    $('why').textContent = why || '';
    $('why').hidden = !why;
    $('name').hidden = $('add').hidden = true;
  }
  async function ask(path, body) {
    const answer = await fetch('/api/v1/device-setup/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket, ...body }),
    });
    if (answer.ok) return answer.status === 204 ? null : answer.json();
    const said = await answer.json().catch(() => ({}));
    throw Object.assign(new Error(said.message || 'Flui did not answer. Start again from your account.'), { said: true });
  }

  async function start() {
    if (!ticket) return show('failed', 'Not added', 'Start again from your account.');
    if (!window.PublicKeyCredential) return show('failed', 'Not on this browser');
    try {
      const given = await ask('options');
      if (/^https?:/.test(given.back)) { $('back').href = given.back; }
      const key = given.options.publicKey;
      key.challenge = bytes(key.challenge);
      key.user.id = bytes(key.user.id);
      for (const known of key.excludeCredentials || []) known.id = bytes(known.id);
      options = given.options;
    } catch (error) {
      show('failed', 'Not added', error.message);
      $('back').hidden = !$('back').href;
    }
  }
  $('add').addEventListener('click', async () => {
    if (!options) return;
    $('add').disabled = true;
    try {
      const made = await navigator.credentials.create(options);
      await ask('finish', {
        name: $('name').value,
        credential: {
          id: made.id, type: made.type, rawId: text(made.rawId),
          response: { attestationObject: text(made.response.attestationObject), clientDataJSON: text(made.response.clientDataJSON) },
        },
      });
      show('done', 'Device added');
      $('back').hidden = false;
    } catch (error) {
      if (error.name === 'InvalidStateError') show('done', 'Already added');
      else if (error.said) show('failed', 'Not added', error.message);
      else { $('add').disabled = false; $('add').textContent = 'Try again'; return; }
      $('back').hidden = false;
    }
  });
  start();
</script>
</body>
</html>
`;

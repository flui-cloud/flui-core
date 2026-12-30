/** The text closed with a full stop, unless it already ends a sentence. */
export function asSentence(text: string): string {
  const said = text.trim();
  return /[.!?…]$/.test(said) ? said : `${said}.`;
}

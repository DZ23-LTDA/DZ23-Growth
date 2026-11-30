const SOFIA_AUTOMATION_MARKER = '\u2063\u200B\u2064\u200C\u2063';

export function markSofiaAutomatedWhatsAppText(text: string): string {
  return hasSofiaAutomationMarker(text) ? text : `${text}${SOFIA_AUTOMATION_MARKER}`;
}

export function hasSofiaAutomationMarker(text: string | undefined): boolean {
  return Boolean(text?.includes(SOFIA_AUTOMATION_MARKER));
}

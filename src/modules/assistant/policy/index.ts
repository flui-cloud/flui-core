/* eslint-disable @typescript-eslint/no-require-imports */
import agentToolNote = require('./agent-tool-note.json');
import systemReminder = require('./system-reminder.json');
import continuationReminder = require('./continuation-reminder.json');
import toolResultsAreData = require('./tool-results-are-data.json');

// Model-facing behavior policy, authored as data in this directory and bundled at build
// time. Kept out of the KB corpus (that is product knowledge) and out of the service code
// (these are tunable rules, not logic). Each file is a list of lines joined into one block.
export const TOOL_RESULTS_ARE_DATA = toolResultsAreData.lines.join('\n');
export const AGENT_TOOL_NOTE = [
  ...agentToolNote.lines,
  TOOL_RESULTS_ARE_DATA,
].join('\n');
export const SYSTEM_REMINDER = systemReminder.lines.join('\n');
export const CONTINUATION_REMINDER = continuationReminder.lines.join('\n');

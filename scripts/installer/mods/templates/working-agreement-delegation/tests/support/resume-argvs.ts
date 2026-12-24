/** The resume commands a real-herdr Bats test restores, which the mod's world test ties to its builder; plain data, so node reads it as is. */
interface ResumeArgvs { unitSession: string; coordinatorSession: string; unit: string[]; escalated: string[]; coordinator: string[] }

/** The unit's session settings every unit argv carries, as a unit in auto mode that does not continue at a usage limit gets them. */
const settings = '{"skillOverrides":{"auto-mode-setup":"off"},"permissions":{"defaultMode":"auto"},"promptSuggestionEnabled":false,"spinnerTipsEnabled":false,'
  + '"feedbackSurveyRate":0,"env":{"CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY":"1"},"tui":"fullscreen"}'
/** The unit's session. */
const unitSession = '5d1c7c2e-8b0a-4f3e-9c61-2a7d4e0b9f13'
/** The coordinator's session. */
const coordinatorSession = '9e4a2b71-3c5d-4e8f-a0b1-c2d3e4f5a6b7'

/** A unit on sonnet, the same unit escalated to opus at high effort, and a coordinator in auto mode. */
export const resumeArgvs: ResumeArgvs = {
  unitSession,
  coordinatorSession,
  unit: ['claude', '--permission-mode', 'auto', '--settings', settings, '--disallowedTools', 'AskUserQuestion', '--model', 'sonnet', '--resume', unitSession],
  escalated: ['claude', '--permission-mode', 'auto', '--settings', settings, '--disallowedTools', 'AskUserQuestion', '--model', 'opus', '--effort', 'high',
    '--resume', unitSession],
  coordinator: ['claude', '--permission-mode', 'auto', '--resume', coordinatorSession],
}

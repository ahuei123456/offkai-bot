export function assistantEnabled() {
  return process.env.OFFKAI_ASSISTANT === 'true' && !!process.env.OPENAI_API_KEY?.trim()
}

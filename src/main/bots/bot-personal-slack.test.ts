import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { createBotTurnAudience } from './bot-turn-audience'
import { expect, it } from 'vitest'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { personalSlackEligible } from './bot-personal-slack'

const owner = { kind: 'owner', privateOrca: true } as const
const direct: AgentJournalMessageItem = {
  kind: 'message',
  role: 'user',
  typedBy: { by: 'host' },
  blocks: [{ type: 'text', text: 'Send a Slack DM' }]
}

it('requires both a private owner conversation and local owner provenance on this message', () => {
  expect(personalSlackEligible(owner, 'codex', direct)).toBe(true)
  expect(personalSlackEligible({ kind: 'owner' }, 'codex', direct)).toBe(false)
  expect(personalSlackEligible({ kind: 'teammates', people: [] }, 'codex', direct)).toBe(false)
  expect(personalSlackEligible({ kind: 'guests' }, 'codex', direct)).toBe(false)
  expect(personalSlackEligible(owner, 'claude', direct)).toBe(false)
  const indirect: Partial<AgentJournalMessageItem>[] = [
    { typedBy: undefined },
    { typedBy: { by: 'device', own: true, deviceId: 'paired' } },
    { typedBy: { by: 'agent' } },
    { origin: 'automation-run' },
    { origin: 'connector' },
    { origin: 'restart-continuation' },
    { memorySource: 'event' },
    { quoted: [[0, 15]] },
    { command: { name: 'compact' } }
  ]
  for (const change of indirect) {
    expect(personalSlackEligible(owner, 'codex', { ...direct, ...change })).toBe(false)
  }
})

it('excludes owner-scoped automation and shared-list conversations before selecting the sender', () => {
  const db = new OrchestrationDb(':memory:')
  try {
    const audience = createBotTurnAudience({
      getOrchestrationDb: () => db,
      getExistingOrchestrationDb: () => db,
      listAutomationRuns: () => [],
      showAutomation: () => {
        throw new Error('No automation')
      },
      lookAround: { botOfLook: () => null, botOfTidyUp: () => null }
    })
    db.recordBotConversationActsFor('private', { actsFor: [{ kind: 'owner' }] })
    db.recordBotConversationActsFor('run', { actsFor: [{ kind: 'owner' }], automationId: 'run' })
    db.recordBotConversationActsFor('shared', {
      actsFor: [{ kind: 'owner' }],
      listHolder: 'teammate:bot:member'
    })
    expect(personalSlackEligible(audience('private'), 'codex', direct)).toBe(true)
    for (const chat of ['run', 'shared', 'unknown']) {
      expect(personalSlackEligible(audience(chat), 'codex', direct)).toBe(false)
    }
  } finally {
    db.close()
  }
})

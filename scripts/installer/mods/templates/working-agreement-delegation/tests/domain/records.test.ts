import { expect } from 'claude-code/testing'

import { test } from '../support/kit'
import { parseNoticeRecord } from '../../hooks/domain/notice'

// contract: a notice record whose handoff keys are not a list of texts reads as no record, so a malformed one is never taken as a sent notice
test('a notice record parses its sent handoff keys only as a list of texts', () => {
  const record = { v: 1, key: 'k', text: 't', isSent: true, sent: [] }
  expect([parseNoticeRecord({ ...record, handoffs: ['sid:1'] }), parseNoticeRecord({ ...record, handoffs: [1] }), parseNoticeRecord({ ...record, handoffs: 'sid:1' })])
    .toEqual([{ ...record, handoffs: ['sid:1'] }, null, null])
})

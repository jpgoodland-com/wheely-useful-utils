import { DELETE } from '@/app/api/auth/delete-account/route'

jest.mock('@/lib/orgs/store', () => ({
  getOrgDeletionReview: jest.fn(async () => ({ needsDecision: [], autoDelete: [], memberOf: 0 })),
  deleteAllOrgData: jest.fn(async () => ({ orgsTransferred: 0, orgsDeleted: 0 })),
  OrgDecisionRequiredError: class extends Error {},
}))
jest.mock('@/lib/audit', () => ({ recordAudit: jest.fn(async () => ({})) }))
jest.mock('@/lib/dynamodb', () => ({
  docClient: { send: jest.fn() },
  TableNames: { Users: 'WheelApp_Users', Wheels: 'WheelApp_Wheels' },
}))

jest.mock('@/lib/email', () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}))

jest.mock('@/lib/session', () => ({ ...jest.requireActual('@/lib/session'), getSession: jest.fn() }))
jest.mock('@/lib/sessions/store', () => ({ ...jest.requireActual('@/lib/sessions/store'), revokeAllSessions: jest.fn().mockResolvedValue(0) }))


jest.mock('@/lib/wheels/store', () => ({ deleteAllWheelData: jest.fn(async () => ({ wheelsDeleted: 1 })) }))
jest.mock('@/lib/access/lifecycle', () => ({ onUserDeleted: jest.fn(async () => {}) }))

jest.mock('@/lib/capacity/store', () => ({
  ...jest.requireActual('@/lib/capacity/store'),
  deleteAllCapacityData: jest.fn(),
}))

const { docClient } = require('@/lib/dynamodb')
const { getSession } = require('@/lib/session')
const { deleteAllCapacityData, DecisionRequiredError } = require('@/lib/capacity/store')

const session = { userId: 'u1', username: 'alice', email: 'alice@example.com', authAt: Date.now() }

const existingWheels = []

function makeRequest(body) {
  return new Request('http://localhost/api/auth/delete-account', {
    method: 'DELETE',
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  deleteAllCapacityData.mockResolvedValue({ plansDeleted: 0, plansTransferred: 0 })
  jest.spyOn(console, 'info').mockImplementation(() => {}) // Silence expected log
  jest.spyOn(console, 'error').mockImplementation(() => {}) // Silence expected error logs
})

describe('DELETE /api/auth/delete-account', () => {
  it('stops with 409 orgsRequiringDecision before deleting anything when an owned org has other members', async () => {
    const orgs = require('@/lib/orgs/store')
    getSession.mockResolvedValue(session)
    const candidate = { userId: 'u2', role: 'admin', fullName: 'Bob' }
    orgs.getOrgDeletionReview.mockResolvedValueOnce({ needsDecision: [{ orgId: '11111111-1111-4111-8111-111111111111', name: 'Acme', candidates: [candidate] }], autoDelete: [], memberOf: 0 })
    const res = await DELETE(makeRequest())
    expect(res.status).toBe(409)
    expect((await res.json()).orgsRequiringDecision[0].name).toBe('Acme')
    expect(orgs.deleteAllOrgData).not.toHaveBeenCalled()
    expect(docClient.send).not.toHaveBeenCalled()
  })

  it('passes org transfer decisions through', async () => {
    const orgs = require('@/lib/orgs/store')
    const orgId = '11111111-1111-4111-8111-111111111111'
    getSession.mockResolvedValue(session)
    orgs.getOrgDeletionReview.mockResolvedValueOnce({ needsDecision: [{ orgId, name: 'Acme', candidates: [{ userId: 'u2' }] }], autoDelete: [], memberOf: 0 })
    docClient.send.mockResolvedValue({ Items: [] })
    const res = await DELETE(makeRequest({ orgDecisions: { [orgId]: { action: 'transfer', newOwnerId: 'u2' } } }))
    expect(res.status).toBe(200)
    expect(orgs.deleteAllOrgData).toHaveBeenCalledWith('u1', { [orgId]: { action: 'transfer', newOwnerId: 'u2' } })
  })

  it('requires a recent re-authentication and deletes nothing without it (H4)', async () => {
    getSession.mockResolvedValue({ ...session, authAt: Date.now() - 11 * 60 * 1000 })
    const res = await DELETE(makeRequest())
    expect(res.status).toBe(401)
    expect((await res.json()).reauthRequired).toBe(true)
    expect(docClient.send).not.toHaveBeenCalled()
  })

  it('returns 401 when not authenticated', async () => {
    getSession.mockResolvedValue(null)
    const res = await DELETE(makeRequest())
    expect(res.status).toBe(401)
  })

  it('happy path - deletes user, wheels, and clears cookie', async () => {
    getSession.mockResolvedValue(session)
    
    // First, query on OwnerIdIndex returns user's wheels
    docClient.send.mockImplementation(async (command) => {
      if (command.constructor.name === 'QueryCommand' || command.input?.IndexName === 'OwnerIdIndex') {
        return { Items: existingWheels.filter(w => w.ownerId === session.userId) }
      }
      return {} // Mock DeleteCommand success
    })

    const res = await DELETE(makeRequest())
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body.success).toBe(true)

    // Verify correct things were deleted
    const calls = docClient.send.mock.calls.map(call => call[0])
    const deletes = calls.filter(cmd => cmd.constructor.name === 'DeleteCommand').map(cmd => cmd.input.Key.PK)

    // Wheels go through the wheel store, then shares to the account are removed.
    const { deleteAllWheelData } = require('@/lib/wheels/store')
    const { onUserDeleted } = require('@/lib/access/lifecycle')
    expect(deleteAllWheelData).toHaveBeenCalledWith('u1')
    expect(onUserDeleted).toHaveBeenCalledWith('u1')
    expect(deletes).toContain('USER#u1')
    expect(deletes).toContain('USER#USERNAME#alice')

    // Verify cookie cleared
    const cookie = res.headers.get('set-cookie')
    expect(cookie).toMatch(/(^|, )session=;/)
    const { revokeAllSessions } = require('@/lib/sessions/store')
    expect(revokeAllSessions).toHaveBeenCalledWith('u1')
    const { recordAudit } = require('@/lib/audit')
    expect(recordAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'account.deleted', actorUserId: 'u1' }))
    expect(cookie).toMatch(/max-age=0/i)

    // Verify compliance logging
    expect(console.info).toHaveBeenCalled()
    const logArg = JSON.parse(console.info.mock.calls[0][0])
    expect(logArg.event).toBe('ACCOUNT_DELETED')
    expect(logArg.userId).toBe('u1')

    // Verify email was sent
    const { sendEmail } = require('@/lib/email')
    expect(sendEmail).toHaveBeenCalledTimes(1)
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      to: 'alice@example.com',
      subject: 'Account Deletion Confirmation'
    }))
  })

  it('skips username deletion if username is absent in session', async () => {
    getSession.mockResolvedValue({ userId: 'u2', authAt: Date.now() })
    
    docClient.send.mockImplementation(async (command) => {
      if (command.constructor.name === 'QueryCommand' || command.input?.IndexName === 'OwnerIdIndex') return { Items: [] }
      return {}
    })

    const res = await DELETE(makeRequest())
    expect(res.status).toBe(200)

    const calls = docClient.send.mock.calls.map(call => call[0])
    const deletes = calls.filter(cmd => cmd.constructor.name === 'DeleteCommand').map(cmd => cmd.input.Key.PK)

    expect(deletes).toContain('USER#u2')
    // No USERNAME delete because there's no username
    expect(deletes.some(pk => pk.includes('USER#USERNAME#'))).toBe(false)
  })

  it('returns 500 on DB error', async () => {
    getSession.mockResolvedValue(session)
    docClient.send.mockRejectedValue(new Error('DB down'))
    
    const res = await DELETE(makeRequest())
    expect(res.status).toBe(500)
  })

  describe('capacity plans', () => {
    const PLAN = '4f9c2a7e-1b3d-4c5e-8f6a-0b1c2d3e4f5a'
    const EDITOR = '5a9c2a7e-1b3d-4c5e-8f6a-0b1c2d3e4f5b'

    beforeEach(() => {
      getSession.mockResolvedValue(session)
      docClient.send.mockResolvedValue({ Items: [] })
    })

    it('cleans up capacity plans before anything else', async () => {
      const res = await DELETE(makeRequest())
      expect(res.status).toBe(200)
      expect(deleteAllCapacityData).toHaveBeenCalledWith('u1', {})
      expect(deleteAllCapacityData.mock.invocationCallOrder[0]).toBeLessThan(docClient.send.mock.invocationCallOrder[0])
    })

    it('passes transfer decisions through', async () => {
      const decisions = { [PLAN]: { action: 'transfer', newOwnerId: EDITOR } }
      await DELETE(makeRequest({ capacityPlanDecisions: decisions }))
      expect(deleteAllCapacityData).toHaveBeenCalledWith('u1', decisions)
    })

    it('returns 409 and deletes nothing when plans need a decision', async () => {
      deleteAllCapacityData.mockRejectedValue(new DecisionRequiredError([{ planId: PLAN, name: 'Team A' }]))
      const res = await DELETE(makeRequest())
      expect(res.status).toBe(409)
      expect((await res.json()).plansRequiringDecision).toEqual([{ planId: PLAN, name: 'Team A' }])
      expect(docClient.send).not.toHaveBeenCalled()
    })

    it('rejects malformed decisions before deleting anything', async () => {
      const res = await DELETE(makeRequest({ capacityPlanDecisions: { [PLAN]: { action: 'keep' } } }))
      expect(res.status).toBe(400)
      expect(deleteAllCapacityData).not.toHaveBeenCalled()
      expect(docClient.send).not.toHaveBeenCalled()
    })
  })
})

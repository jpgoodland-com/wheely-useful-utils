/**
 * GET/PUT/DELETE /api/wheels/:id over the real wheel and access stores.
 */
jest.mock('@/lib/dynamodb', () => {
  const { createFakeDynamo } = require('@/__tests__/helpers/fakeDynamo')
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: 'WheelApp_Users', Wheels: 'WheelApp_Wheels', Orgs: 'WheelApp_Orgs', Access: 'WheelApp_Access', Audit: 'WheelApp_Audit' },
  }
})
jest.mock('@/lib/email', () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/lib/session', () => ({ getSession: jest.fn() }))

const { docClient } = require('@/lib/dynamodb')
const { getSession } = require('@/lib/session')
const { sendEmail } = require('@/lib/email')
const { seedUser } = require('@/__tests__/helpers/users')
const { GET, DELETE, PUT } = require('@/app/api/wheels/[id]/route')

const WHEELS = 'WheelApp_Wheels'
const ACCESS = 'WheelApp_Access'
const WID = '00000000-0000-4000-8000-0000000000a1'
const categories = [
  { id: 'c1', name: 'Alpha', weight: 10, color: '#f00' },
  { id: 'c2', name: 'Beta', weight: 10, color: '#0f0' },
]

const as = (userId) => getSession.mockResolvedValue(userId ? { userId, username: userId } : null)
const params = (id = WID) => ({ params: Promise.resolve({ id }) })
const req = (method, body) =>
  new Request(`http://localhost/api/wheels/${WID}`, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
const put = (body, id) => PUT(req('PUT', body), params(id))
const wheelNow = () => docClient.get(WHEELS, `WHEEL#${WID}`)

/** A legacy wheel (arrays, no version), as written before the access layer. */
function seedLegacyWheel(fields = {}) {
  docClient.put(WHEELS, { PK: `WHEEL#${WID}`, wheelId: WID, name: 'Test Wheel', ownerId: 'owner1', collaborators: ['collab1'], viewers: ['viewer1'], categories, ...fields })
}

beforeEach(() => {
  docClient.reset()
  docClient.beforeSend = null
  jest.clearAllMocks()
  jest.spyOn(console, 'error').mockImplementation(() => {})
  jest.spyOn(console, 'info').mockImplementation(() => {})
  for (const name of ['owner1', 'collab1', 'viewer1', 'stranger', 'alice']) seedUser(docClient, { userId: name, username: name, firstName: name[0].toUpperCase() + name.slice(1), lastName: 'Test' })
  seedLegacyWheel()
})
afterEach(() => jest.restoreAllMocks())

describe('GET /api/wheels/[id]', () => {
  it('returns the wheel, the role and the people it is shared with', async () => {
    as('owner1')
    const res = await GET(req('GET'), params())
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ wheelId: WID, role: 'owner', collaborators: ['collab1'], viewers: ['viewer1'] })
    expect(body.collaboratorDetails).toEqual([expect.objectContaining({ userId: 'collab1', fullName: 'Collab1 Test', email: 'collab1@example.com' })])
  })

  it('hides emails from people who can not change sharing', async () => {
    for (const [user, role] of [['collab1', 'edit'], ['viewer1', 'view']]) {
      as(user)
      const body = await (await GET(req('GET'), params())).json()
      expect(body.role).toBe(role)
      expect([...body.collaboratorDetails, ...body.viewerDetails].every((p) => p.email === undefined)).toBe(true)
    }
  })

  it('answers 404 to strangers, for missing wheels and for malformed ids, and 401 signed out', async () => {
    as('stranger')
    expect((await GET(req('GET'), params())).status).toBe(404)
    as('owner1')
    expect((await GET(req('GET'), params('00000000-0000-4000-8000-0000000000ff'))).status).toBe(404)
    expect((await GET(req('GET'), params('WHEEL#x'))).status).toBe(404)
    as(null)
    expect((await GET(req('GET'), params())).status).toBe(401)
  })

  it('leaves deleted accounts out of the people lists', async () => {
    const { DeleteCommand } = require('@aws-sdk/lib-dynamodb')
    await docClient.send(new DeleteCommand({ TableName: 'WheelApp_Users', Key: { PK: 'USER#viewer1' } }))
    as('owner1')
    expect((await (await GET(req('GET'), params())).json()).viewerDetails).toEqual([])
  })
})

describe('DELETE /api/wheels/[id]', () => {
  it('lets the owner delete the wheel and its index rows', async () => {
    as('owner1')
    await put({ action: 'share', payload: { identifier: 'alice', role: 'viewer' } })
    expect(docClient.items(ACCESS).length).toBeGreaterThan(0)
    const res = await DELETE(req('DELETE'), params())
    expect(res.status).toBe(200)
    expect(wheelNow()).toBeUndefined()
    expect(docClient.items(ACCESS)).toEqual([])
  })

  it('refuses collaborators (403) and strangers (404)', async () => {
    as('collab1')
    expect((await DELETE(req('DELETE'), params())).status).toBe(403)
    as('stranger')
    expect((await DELETE(req('DELETE'), params())).status).toBe(404)
    expect(wheelNow()).toBeDefined()
  })

  it('hides internal errors behind a 500', async () => {
    as('owner1')
    docClient.beforeSend = () => {
      throw new Error('DB down')
    }
    const res = await DELETE(req('DELETE'), params())
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Internal Error')
  })
})

describe('PUT updateCategories', () => {
  const edited = [{ id: 'c1', name: 'Alpha', weight: 5, color: '#f00', selectedCount: 2 }, { name: 'New' }]

  it('lets owners and collaborators save, copying only known fields', async () => {
    for (const user of ['owner1', 'collab1']) {
      as(user)
      expect((await put({ action: 'updateCategories', payload: [...edited, { name: 'X', weight: 1, isAdmin: true }] })).status).toBe(200)
    }
    const saved = wheelNow()
    expect(saved.categories[0]).toEqual(edited[0])
    expect(saved.categories[1]).toMatchObject({ name: 'New', weight: 10, color: '#ffffff', id: expect.any(String) })
    expect(saved.categories[2].isAdmin).toBeUndefined()
    expect(saved.version).toBe(2)
  })

  it('refuses viewers (403) and strangers (404) before validating anything', async () => {
    as('viewer1')
    expect((await put({ action: 'updateCategories', payload: edited })).status).toBe(403)
    as('stranger')
    expect((await put({ action: 'updateCategories', payload: 'nope' })).status).toBe(404)
    expect(wheelNow().categories).toEqual(categories)
  })

  it.each([
    ['not an array', 'nope'],
    ['too many', Array.from({ length: 51 }, () => ({ name: 'x' }))],
    ['a long name', [{ name: 'x'.repeat(51) }]],
    ['a bad weight', [{ name: 'x', weight: 0 }]],
    ['a non-object', [null]],
  ])('returns 400 for %s', async (_, payload) => {
    as('owner1')
    expect((await put({ action: 'updateCategories', payload })).status).toBe(400)
  })

  it('returns 400 for an unknown action and a prototype-key body, 413 when oversized', async () => {
    as('owner1')
    expect((await put({ action: 'explode' })).status).toBe(400)
    expect((await PUT(new Request('http://localhost/x', { method: 'PUT', body: '{"__proto__":{"x":1},"action":"updateCategories"}' }), params())).status).toBe(400)
    expect((await put({ action: 'updateCategories', payload: [{ name: 'x'.repeat(40_000) }] })).status).toBe(413)
  })
})

describe('PUT share / unshare', () => {
  it('shares with a user by username, emails them and audits it', async () => {
    as('owner1')
    const res = await put({ action: 'share', payload: { identifier: 'alice', role: 'collaborator' } })
    expect(res.status).toBe(200)
    expect(wheelNow().access).toEqual({ collab1: 'edit', viewer1: 'view', alice: 'edit' })
    expect(docClient.items(ACCESS).map((g) => g.principalKey).sort()).toEqual(['USER#alice', 'USER#collab1', 'USER#viewer1'])
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'alice@example.com', subject: 'A wheel has been shared with you!' }))
    expect(docClient.items('WheelApp_Audit').map((a) => a.action)).toEqual(['access.shared'])
  })

  it('refuses collaborators (403) and strangers (404) before looking anyone up', async () => {
    as('collab1')
    expect((await put({ action: 'share', payload: { identifier: 'alice', role: 'viewer' } })).status).toBe(403)
    as('stranger')
    expect((await put({ action: 'share', payload: { identifier: 'nobody', role: 'bad' } })).status).toBe(404)
  })

  it('validates the identifier and role, and reports unknown people as 404', async () => {
    as('owner1')
    expect((await put({ action: 'share', payload: { identifier: '', role: 'viewer' } })).status).toBe(400)
    expect((await put({ action: 'share', payload: { identifier: 'x'.repeat(101), role: 'viewer' } })).status).toBe(400)
    expect((await put({ action: 'share', payload: { identifier: 'alice', role: 'owner' } })).status).toBe(400)
    expect((await put({ action: 'share', payload: { identifier: 'nobody@example.com', role: 'viewer' } })).status).toBe(404)
  })

  it('no longer finds people by full name (no user-table scans)', async () => {
    as('owner1')
    expect((await put({ action: 'share', payload: { identifier: 'Alice Test', role: 'viewer' } })).status).toBe(404)
    expect(docClient.calls.some((c) => c.name === 'ScanCommand')).toBe(false)
  })

  it('removes a person; collaborators may only remove themselves', async () => {
    as('collab1')
    expect((await put({ action: 'unshare', payload: { userId: 'viewer1' } })).status).toBe(403)
    expect((await put({ action: 'unshare', payload: { userId: 'collab1' } })).status).toBe(200)
    as('owner1')
    expect((await put({ action: 'unshare', payload: { userId: 'viewer1' } })).status).toBe(200)
    expect((await put({ action: 'unshare', payload: { userId: 'viewer1' } })).status).toBe(404)
    expect((await put({ action: 'unshare', payload: {} })).status).toBe(400)
    expect(wheelNow().access).toEqual({})
    expect(docClient.items(ACCESS)).toEqual([])
    as('viewer1')
    expect((await GET(req('GET'), params())).status).toBe(404)
  })
})

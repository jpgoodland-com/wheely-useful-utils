/**
 * POST /api/wheels/:id/spin over the real wheel and access stores. The
 * server picks the winners for every role that can see the wheel.
 */
jest.mock('@/lib/dynamodb', () => {
  const { createFakeDynamo } = require('@/__tests__/helpers/fakeDynamo')
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: 'WheelApp_Users', Wheels: 'WheelApp_Wheels', Orgs: 'WheelApp_Orgs', Access: 'WheelApp_Access', Audit: 'WheelApp_Audit' },
  }
})
jest.mock('@/lib/session', () => ({ getSession: jest.fn() }))

const crypto = require('crypto')
const { docClient } = require('@/lib/dynamodb')
const { getSession } = require('@/lib/session')
const { POST } = require('@/app/api/wheels/[id]/spin/route')

const WHEELS = 'WheelApp_Wheels'
const WID = '00000000-0000-4000-8000-0000000000a1'

const categories = [
  { id: 'c1', name: 'Alpha', weight: 10, color: '#f00' },
  { id: 'c2', name: 'Beta', weight: 10, color: '#0f0' },
  { id: 'c3', name: 'Gamma', weight: 10, color: '#00f' },
]

function seedWheel(fields = {}) {
  const wheel = { PK: `WHEEL#${WID}`, wheelId: WID, name: 'Test', ownerId: 'owner1', orgId: null, access: { collab1: 'edit', viewer1: 'view' }, teamAccess: {}, orgAccess: null, grantOrgId: null, categories, version: 1, ...fields }
  docClient.put(WHEELS, wheel)
  return wheel
}

const as = (userId) => getSession.mockResolvedValue(userId ? { userId } : null)
const spin = (body, id = WID) =>
  POST(new Request(`http://localhost/api/wheels/${id}/spin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }), { params: Promise.resolve({ id }) })

beforeEach(() => {
  docClient.reset()
  docClient.beforeSend = null
  jest.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => jest.restoreAllMocks())

describe('POST /api/wheels/[id]/spin', () => {
  it('returns a winner and saves the new weights under the next version', async () => {
    seedWheel()
    as('owner1')
    const res = await spin()
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.winners).toHaveLength(1)
    const saved = docClient.get(WHEELS, `WHEEL#${WID}`)
    expect(saved.version).toBe(2)
    expect(saved.categories).toEqual(body.newCategories)
    const winner = saved.categories.find((c) => c.id === body.winners[0].id)
    expect(winner).toMatchObject({ selectedCount: 1 })
    expect(winner.weight).toBeLessThan(10)
  })

  it('conserves the total weight over several spins', async () => {
    seedWheel()
    as('owner1')
    const body = await (await spin({ count: 3 })).json()
    expect(body.winners).toHaveLength(3)
    expect(body.newCategories.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(30, 5)
  })

  it.each([[9999, 100], [0, 1], [-4, 1], ['7', 1], [2.5, 1]])('clamps count %p to %p', async (count, expected) => {
    seedWheel()
    as('owner1')
    expect((await (await spin({ count })).json()).winners).toHaveLength(expected)
  })

  it('returns the only category without saving anything', async () => {
    seedWheel({ categories: [categories[0]] })
    as('owner1')
    const body = await (await spin()).json()
    expect(body.winners).toEqual([categories[0]])
    expect(docClient.get(WHEELS, `WHEEL#${WID}`).version).toBe(1)
  })

  it('returns 400 when the wheel has no categories', async () => {
    seedWheel({ categories: [] })
    as('owner1')
    expect((await spin()).status).toBe(400)
  })

  it('lets collaborators and viewers spin, and hides the wheel from strangers', async () => {
    seedWheel()
    for (const user of ['collab1', 'viewer1']) {
      as(user)
      expect((await spin()).status).toBe(200)
    }
    as('stranger')
    expect((await spin()).status).toBe(404)
  })

  it('returns 401 signed out and 404 for missing or malformed ids', async () => {
    as(null)
    expect((await spin()).status).toBe(401)
    as('owner1')
    expect((await spin()).status).toBe(404)
    expect((await spin(undefined, '../x')).status).toBe(404)
  })

  it('spins a legacy wheel (collaborator/viewer arrays) and saves it in the new shape', async () => {
    docClient.put(WHEELS, { PK: `WHEEL#${WID}`, wheelId: WID, name: 'Old', ownerId: 'owner1', collaborators: ['collab1'], viewers: ['viewer1'], categories })
    as('viewer1')
    expect((await spin()).status).toBe(200)
    const saved = docClient.get(WHEELS, `WHEEL#${WID}`)
    expect(saved).toMatchObject({ version: 1, access: { collab1: 'edit', viewer1: 'view' } })
    expect(saved.collaborators).toBeUndefined()
    expect(docClient.items('WheelApp_Access').map((g) => g.principalKey).sort()).toEqual(['USER#collab1', 'USER#viewer1'])
  })

  it('re-picks on a concurrent edit instead of overwriting it', async () => {
    seedWheel()
    as('owner1')
    let raced = false
    docClient.beforeSend = (name, input, db) => {
      if (name === 'TransactWriteCommand' && !raced) {
        raced = true
        db.put(WHEELS, { ...db.get(WHEELS, `WHEEL#${WID}`), name: 'Renamed', version: 2 })
      }
    }
    expect((await spin()).status).toBe(200)
    expect(docClient.get(WHEELS, `WHEEL#${WID}`)).toMatchObject({ name: 'Renamed', version: 3 })
  })

  it('uses the CSPRNG for winners', async () => {
    seedWheel()
    as('owner1')
    const spy = jest.spyOn(crypto, 'randomBytes')
    await spin()
    expect(spy).toHaveBeenCalled()
  })

  it('hides internal errors behind a 500', async () => {
    seedWheel()
    as('owner1')
    docClient.beforeSend = () => {
      throw new Error('DB down')
    }
    const res = await spin()
    expect(res.status).toBe(500)
    expect((await res.json()).error).toBe('Internal Error')
  })
})

/**
 * Wheels as an access-layer asset: shared with teams and orgs through
 * /api/access, listed by GET /api/wheels, org-owned wheels, and account
 * deletion.
 */
jest.mock('@/lib/dynamodb', () => {
  const { createFakeDynamo } = require('@/__tests__/helpers/fakeDynamo')
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: 'WheelApp_Users', Wheels: 'WheelApp_Wheels', Orgs: 'WheelApp_Orgs', Access: 'WheelApp_Access', Audit: 'WheelApp_Audit' },
  }
})
jest.mock('@/lib/email', () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/lib/session', () => ({ ...jest.requireActual('@/lib/session'), getSession: jest.fn() }))

const { docClient } = require('@/lib/dynamodb')
const { getSession } = require('@/lib/session')
const orgs = require('@/lib/orgs/store')
const wheels = require('@/lib/wheels/store')
const { onUserDeleted } = require('@/lib/access/lifecycle')
const { seedOrgWorld } = require('@/__tests__/helpers/accessFixtures')
const list = require('@/app/api/wheels/route')
const one = require('@/app/api/wheels/[id]/route')
const spin = require('@/app/api/wheels/[id]/spin/route')
const sharing = require('@/app/api/access/[type]/[assetId]/route')
const move = require('@/app/api/access/[type]/[assetId]/move/route')
const shared = require('@/app/api/access/shared/route')

const WHEELS = 'WheelApp_Wheels'
const ACCESS = 'WheelApp_Access'

const as = (userId) => getSession.mockResolvedValue(userId ? { userId, username: userId, authAt: Date.now() } : null)
const params = (p) => ({ params: Promise.resolve(p) })
const req = (method, body, url = 'http://localhost/x') =>
  new Request(url, { method, headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
const status = async (p) => (await p).status

let world
let wheelId
const listFor = async (userId) => {
  as(userId)
  return (await list.GET(req('GET'))).json()
}
const shareWith = (principal, role) => sharing.PUT(req('PUT', { principal, role }), params({ type: 'wheel', assetId: wheelId }))
const editCategories = () => one.PUT(req('PUT', { action: 'updateCategories', payload: [{ name: 'A' }, { name: 'B' }] }), params({ id: wheelId }))
const doSpin = () => spin.POST(req('POST', {}), params({ id: wheelId }))

beforeEach(async () => {
  docClient.reset()
  jest.spyOn(console, 'info').mockImplementation(() => {})
  jest.spyOn(console, 'error').mockImplementation(() => {})
  world = await seedOrgWorld(docClient)
  as('u-owner')
  const res = await list.POST(req('POST', { name: 'Lunch', categories: [{ name: 'Tacos' }, { name: 'Ramen' }] }))
  wheelId = (await res.json()).wheelId
})
afterEach(() => jest.restoreAllMocks())

describe('team and org grants', () => {
  it('creates wheels in the new shape', () => {
    expect(docClient.get(WHEELS, `WHEEL#${wheelId}`)).toMatchObject({ ownerId: 'u-owner', orgId: null, access: {}, version: 1 })
  })

  it('lets a team edit, lists the wheel for its members only', async () => {
    as('u-owner')
    expect(await status(shareWith({ type: 'team', teamId: world.core }, 'edit'))).toBe(200)
    expect((await listFor('u-alice')).map((w) => [w.wheelId, w.role])).toEqual([[wheelId, 'edit']])
    as('u-alice')
    expect(await status(editCategories())).toBe(200)
    expect(await listFor('u-bob')).toEqual([])
    as('u-bob')
    expect(await status(doSpin())).toBe(404)
  })

  it('lets the whole org view and spin, but not edit', async () => {
    as('u-owner')
    await shareWith({ type: 'org', orgId: world.orgId }, 'view')
    as('u-bob')
    expect(await status(doSpin())).toBe(200)
    expect(await status(editCategories())).toBe(403)
    const res = await shared.GET(req('GET', undefined, 'http://localhost/api/access/shared?type=wheel'))
    expect((await res.json()).items).toEqual([expect.objectContaining({ type: 'wheel', assetId: wheelId, role: 'view' })])
  })

  it('drops access as soon as the member leaves the org', async () => {
    as('u-owner')
    await shareWith({ type: 'team', teamId: world.core }, 'edit')
    await orgs.removeMember(world.orgId, 'u-boss', 'u-alice')
    expect(await listFor('u-alice')).toEqual([])
    as('u-alice')
    expect(await status(one.GET(req('GET'), params({ id: wheelId })))).toBe(404)
  })

  it('does not let collaborators share (sharing needs the owner)', async () => {
    as('u-owner')
    await shareWith({ type: 'team', teamId: world.core }, 'edit')
    as('u-alice')
    expect(await status(shareWith({ type: 'user', userId: 'u-bob' }, 'view'))).toBe(403)
  })
})

describe('org-owned wheels', () => {
  beforeEach(async () => {
    as('u-owner')
    expect(await status(move.POST(req('POST', { orgId: world.orgId }), params({ type: 'wheel', assetId: wheelId })))).toBe(200)
  })

  it('gives org admins manage: they see, share and delete it', async () => {
    expect((await listFor('u-admin')).map((w) => w.role)).toEqual(['manage'])
    as('u-admin')
    expect(await status(one.PUT(req('PUT', { action: 'share', payload: { identifier: 'alice', role: 'viewer' } }), params({ id: wheelId })))).toBe(200)
    expect(await status(one.DELETE(req('DELETE'), params({ id: wheelId })))).toBe(200)
    expect(docClient.items(ACCESS)).toEqual([])
  })

  it('follows the org policy for sharing outside it', async () => {
    as('u-owner')
    expect(await status(one.PUT(req('PUT', { action: 'share', payload: { identifier: 'outsider', role: 'viewer' } }), params({ id: wheelId })))).toBe(403)
    await orgs.updateOrgSettings(world.orgId, 'u-boss', { externalSharing: 'anyone' })
    as('u-owner')
    expect(await status(one.PUT(req('PUT', { action: 'share', payload: { identifier: 'outsider', role: 'viewer' } }), params({ id: wheelId })))).toBe(200)
  })

  it('passes to the org owner when its steward leaves', async () => {
    await orgs.leaveOrg(world.orgId, 'u-owner')
    expect(docClient.get(WHEELS, `WHEEL#${wheelId}`).ownerId).toBe('u-boss')
    expect((await listFor('u-boss')).map((w) => [w.wheelId, w.role])).toEqual([[wheelId, 'owner']])
    expect(await listFor('u-owner')).toEqual([])
  })
})

describe('account deletion', () => {
  it('deletes personal wheels with their index rows, and leaves org wheels for the org', async () => {
    as('u-owner')
    await shareWith({ type: 'team', teamId: world.core }, 'view')
    const orgWheel = (await (await list.POST(req('POST', { name: 'Org', categories: [] }))).json()).wheelId
    await move.POST(req('POST', { orgId: world.orgId }), params({ type: 'wheel', assetId: orgWheel }))

    expect(await wheels.deleteAllWheelData('u-owner')).toEqual({ wheelsDeleted: 1 })
    expect(docClient.get(WHEELS, `WHEEL#${wheelId}`)).toBeUndefined()
    expect(docClient.get(WHEELS, `WHEEL#${orgWheel}`)).toBeDefined()
    expect(docClient.items(ACCESS).map((g) => g.assetId)).toEqual([orgWheel])
  })

  it('removes the account from shared wheels, indexed and legacy', async () => {
    as('u-owner')
    await shareWith({ type: 'user', userId: 'u-alice' }, 'edit')
    const legacyId = '00000000-0000-4000-8000-0000000000b2'
    docClient.put(WHEELS, { PK: `WHEEL#${legacyId}`, wheelId: legacyId, name: 'Old', ownerId: 'u-bob', collaborators: ['u-alice'], viewers: [], categories: [] })

    await wheels.deleteAllWheelData('u-alice')
    await onUserDeleted('u-alice')
    expect(docClient.get(WHEELS, `WHEEL#${wheelId}`).access).toEqual({})
    expect(docClient.get(WHEELS, `WHEEL#${legacyId}`)).toMatchObject({ access: {}, version: 1 })
    expect(docClient.get(WHEELS, `WHEEL#${legacyId}`).collaborators).toBeUndefined()
    expect(docClient.items(ACCESS).filter((g) => g.principalKey === 'USER#u-alice')).toEqual([])
  })
})

describe('creation limits and validation', () => {
  it('stops at 25 owned wheels', async () => {
    as('u-carol')
    for (let i = 0; i < 25; i++) expect(await status(list.POST(req('POST', { name: `W${i}`, categories: [] })))).toBe(200)
    const res = await list.POST(req('POST', { name: 'One more', categories: [] }))
    expect(res.status).toBe(403)
    expect((await res.json()).error).toMatch(/Maximum of 25/)
  })

  it.each([
    [{ name: '', categories: [] }, /between 1 and 100/],
    [{ name: 'x', categories: 'no' }, /up to 50/],
    [{ name: 'x', categories: [{ weight: -1 }] }, /positive number/],
    [{ name: 'x', categories: [{ name: 5 }] }, /Invalid category/],
  ])('rejects %j', async (body, message) => {
    as('u-carol')
    const res = await list.POST(req('POST', body))
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(message)
  })
})
